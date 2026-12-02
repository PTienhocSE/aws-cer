import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { getAuthUserOrDemo } from '@/lib/auth';
import { reconcileUserProgress } from '@/lib/progress-sync';

export async function GET(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const authUser = await getAuthUserOrDemo(req);
    if (!authUser) return NextResponse.json({ error: 'Chưa đăng nhập' }, { status: 401 });
    const { id } = await params;

    const session = await prisma.practiceSession.findUnique({
      where: { id },
      include: {
        answers: true,
      },
    });

    if (!session) {
      return NextResponse.json({ error: 'Không tìm thấy phiên luyện tập' }, { status: 404 });
    }

    const isGuestOrDemo =
      authUser.role === 'GUEST' ||
      authUser.email === 'guest@aws-cert.local' ||
      authUser.email === 'guest@awscer.local' ||
      authUser.email?.includes('guest') ||
      req.headers.get('x-guest-mode') === '1' ||
      session.userId === 'guest-learner';

    if (session.userId !== authUser.userId && !isGuestOrDemo) {
      return NextResponse.json({ error: 'Không tìm thấy phiên luyện tập' }, { status: 404 });
    }

    return NextResponse.json({ session });
  } catch (error) {
    console.error('Get practice session error:', error);
    return NextResponse.json({ error: 'Lỗi tải thông tin phiên' }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest, { params }: { params: Promise<{ id: string }> }) {
  try {
    const authUser = await getAuthUserOrDemo(req);
    if (!authUser) return NextResponse.json({ error: 'Chưa đăng nhập' }, { status: 401 });
    const { id } = await params;

    const session = await prisma.practiceSession.findUnique({
      where: { id },
      select: {
        id: true,
        userId: true,
        questionBankId: true,
        answers: {
          select: {
            id: true,
            questionId: true,
            isCorrect: true,
            createdAt: true,
          },
        },
      },
    });

    if (!session) {
      return NextResponse.json({ error: 'Không tìm thấy phiên luyện tập' }, { status: 404 });
    }

    const isGuestOrDemo =
      authUser.role === 'GUEST' ||
      authUser.email === 'guest@aws-cert.local' ||
      authUser.email === 'guest@awscer.local' ||
      authUser.email?.includes('guest') ||
      req.headers.get('x-guest-mode') === '1' ||
      session.userId === 'guest-learner';

    if (session.userId !== authUser.userId && !isGuestOrDemo) {
      return NextResponse.json({ error: 'Không tìm thấy phiên luyện tập' }, { status: 404 });
    }

    const deletedAnswers = session.answers;
    const affectedQuestionIds = Array.from(new Set(deletedAnswers.map((a) => a.questionId)));

    // 1. Delete the practice session (cascades and deletes its PracticeAnswer rows)
    await prisma.practiceSession.delete({
      where: { id },
    });

    let removedQuestionsCount = 0;
    if (affectedQuestionIds.length > 0) {
      // 2. Reconcile UserQuestionProgress & enrollment progressPercent
      const syncRes = await reconcileUserProgress(session.userId, {
        questionIds: affectedQuestionIds,
        questionBankId: session.questionBankId,
      });
      removedQuestionsCount = syncRes.removedOrphans;

      // 3. Decrement DailyStudyActivity counts for the deleted answers
      const dailyDeltas = new Map<
        string,
        { answered: number; correct: number; incorrect: number }
      >();
      for (const ans of deletedAnswers) {
        const dateKey = ans.createdAt.toISOString().split('T')[0];
        const curr = dailyDeltas.get(dateKey) || { answered: 0, correct: 0, incorrect: 0 };
        curr.answered++;
        if (ans.isCorrect) curr.correct++;
        else curr.incorrect++;
        dailyDeltas.set(dateKey, curr);
      }

      const existingActivities = await prisma.dailyStudyActivity.findMany({
        where: {
          userId: session.userId,
          questionBankId: session.questionBankId,
          activityDate: { in: Array.from(dailyDeltas.keys()) },
        },
      });

      await Promise.all(
        existingActivities.map((act) => {
          const delta = dailyDeltas.get(act.activityDate);
          if (!delta) return Promise.resolve();
          const nextAnswered = Math.max(0, act.answeredQuestions - delta.answered);
          const nextCorrect = Math.max(0, act.correctAnswers - delta.correct);
          const nextIncorrect = Math.max(0, act.incorrectAnswers - delta.incorrect);
          if (nextAnswered === 0 && act.mockExamsCompleted === 0) {
            return prisma.dailyStudyActivity.delete({ where: { id: act.id } });
          }
          return prisma.dailyStudyActivity.update({
            where: { id: act.id },
            data: {
              answeredQuestions: nextAnswered,
              correctAnswers: nextCorrect,
              incorrectAnswers: nextIncorrect,
            },
          });
        })
      );
    }

    return NextResponse.json({
      message: 'Đã xóa phiên luyện tập và gỡ các câu của phiên khỏi danh sách đã làm',
      removedQuestionsCount,
    });
  } catch (error) {
    console.error('Delete practice session error:', error);
    return NextResponse.json({ error: 'Lỗi xóa phiên luyện tập' }, { status: 500 });
  }
}
