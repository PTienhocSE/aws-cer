import { prisma } from '@/lib/prisma';
import { calculateSuperMemo2 } from '@/lib/spaced-repetition';

interface AnswerEvent {
  questionId: string;
  questionBankId: string;
  isCorrect: boolean;
  confidenceLevel: number | null;
  at: Date;
}

/**
 * Reconciles UserQuestionProgress (and optional enrollment progressPercent)
 * against remaining PracticeAnswers and completed MockExamAnswers for a user.
 * Removes orphan progress rows whose sessions/exams no longer exist.
 */
export async function reconcileUserProgress(
  userId: string,
  options?: { questionIds?: string[]; questionBankId?: string }
): Promise<{ removedOrphans: number; updatedQuestions: number }> {
  const targetQuestionIds = options?.questionIds;
  if (targetQuestionIds && targetQuestionIds.length === 0) {
    return { removedOrphans: 0, updatedQuestions: 0 };
  }

  const questionFilter = targetQuestionIds
    ? { questionId: { in: targetQuestionIds } }
    : options?.questionBankId
    ? { questionBankId: options.questionBankId }
    : {};

  const [existingProgressRows, remainingPracticeAnswers, remainingExamAnswers] =
    await Promise.all([
      prisma.userQuestionProgress.findMany({
        where: { userId, ...questionFilter },
        select: { questionId: true, questionBankId: true },
      }),
      prisma.practiceAnswer.findMany({
        where: {
          ...(targetQuestionIds ? { questionId: { in: targetQuestionIds } } : {}),
          session: {
            userId,
            ...(options?.questionBankId && !targetQuestionIds
              ? { questionBankId: options.questionBankId }
              : {}),
          },
        },
        select: {
          questionId: true,
          isCorrect: true,
          confidenceLevel: true,
          createdAt: true,
          session: { select: { questionBankId: true } },
        },
        orderBy: { createdAt: 'asc' },
      }),
      prisma.mockExamAnswer.findMany({
        where: {
          ...(targetQuestionIds ? { questionId: { in: targetQuestionIds } } : {}),
          isCorrect: { not: null },
          examAttempt: {
            userId,
            isCompleted: true,
            ...(options?.questionBankId && !targetQuestionIds
              ? { questionBankId: options.questionBankId }
              : {}),
          },
        },
        select: {
          questionId: true,
          isCorrect: true,
          examAttempt: {
            select: {
              questionBankId: true,
              submittedAt: true,
              startedAt: true,
            },
          },
        },
      }),
    ]);

  const eventsByQuestion = new Map<string, AnswerEvent[]>();

  for (const pa of remainingPracticeAnswers) {
    const list = eventsByQuestion.get(pa.questionId) || [];
    list.push({
      questionId: pa.questionId,
      questionBankId: pa.session.questionBankId,
      isCorrect: pa.isCorrect,
      confidenceLevel: pa.confidenceLevel,
      at: pa.createdAt,
    });
    eventsByQuestion.set(pa.questionId, list);
  }

  for (const ea of remainingExamAnswers) {
    if (ea.isCorrect === null) continue;
    const list = eventsByQuestion.get(ea.questionId) || [];
    list.push({
      questionId: ea.questionId,
      questionBankId: ea.examAttempt.questionBankId,
      isCorrect: ea.isCorrect,
      confidenceLevel: null,
      at: ea.examAttempt.submittedAt || ea.examAttempt.startedAt,
    });
    eventsByQuestion.set(ea.questionId, list);
  }

  const allInvolvedQuestionIds = new Set<string>([
    ...(targetQuestionIds || []),
    ...existingProgressRows.map((p) => p.questionId),
    ...Array.from(eventsByQuestion.keys()),
  ]);

  const toDeleteIds: string[] = [];
  const upsertOps: Promise<any>[] = [];
  const affectedBankIds = new Set<string>(
    existingProgressRows.map((p) => p.questionBankId)
  );
  if (options?.questionBankId) affectedBankIds.add(options.questionBankId);

  for (const qId of allInvolvedQuestionIds) {
    const events = eventsByQuestion.get(qId);
    if (!events || events.length === 0) {
      toDeleteIds.push(qId);
      continue;
    }

    events.sort((a, b) => a.at.getTime() - b.at.getTime());
    let correctAttempts = 0;
    let incorrectAttempts = 0;
    let easinessFactor = 2.5;
    let intervalDays = 0;
    let masteryStatus = 'NEW';
    let nextReviewAt: Date | null = null;

    for (const ev of events) {
      affectedBankIds.add(ev.questionBankId);
      if (ev.isCorrect) correctAttempts++;
      else incorrectAttempts++;

      const quality = ev.isCorrect ? Math.min(5, (ev.confidenceLevel ?? 3) + 1) : 1;
      const sm2 = calculateSuperMemo2({
        quality,
        easinessFactor,
        intervalDays,
        repetitions: correctAttempts,
      });
      easinessFactor = sm2.easinessFactor;
      intervalDays = sm2.intervalDays;
      masteryStatus = sm2.masteryStatus;
      nextReviewAt = sm2.nextReviewAt;
    }

    const latest = events[events.length - 1];
    upsertOps.push(
      prisma.userQuestionProgress.upsert({
        where: { userId_questionId: { userId, questionId: qId } },
        create: {
          userId,
          questionId: qId,
          questionBankId: latest.questionBankId,
          attempts: events.length,
          correctAttempts,
          incorrectAttempts,
          lastAnswerCorrect: latest.isCorrect,
          confidenceLevel: latest.confidenceLevel,
          masteryStatus,
          easinessFactor,
          intervalDays,
          nextReviewAt,
          lastReviewedAt: latest.at,
        },
        update: {
          attempts: events.length,
          correctAttempts,
          incorrectAttempts,
          lastAnswerCorrect: latest.isCorrect,
          confidenceLevel: latest.confidenceLevel,
          masteryStatus,
          easinessFactor,
          intervalDays,
          nextReviewAt,
          lastReviewedAt: latest.at,
        },
      })
    );
  }

  let removedOrphans = 0;
  if (toDeleteIds.length > 0) {
    const delRes = await prisma.userQuestionProgress.deleteMany({
      where: {
        userId,
        questionId: { in: toDeleteIds },
      },
    });
    removedOrphans = delRes.count;
  }

  if (upsertOps.length > 0) {
    // Batch updates safely
    const chunkSize = 50;
    for (let i = 0; i < upsertOps.length; i += chunkSize) {
      await Promise.all(upsertOps.slice(i, i + chunkSize));
    }
  }

  // Update enrollment progressPercent for affected banks
  if (affectedBankIds.size > 0) {
    const bankIds = Array.from(affectedBankIds);
    const banks = await prisma.questionBank.findMany({
      where: { id: { in: bankIds } },
      select: { id: true, totalQuestions: true },
    });

    await Promise.all(
      banks.map(async (bank) => {
        const remainingCount = await prisma.userQuestionProgress.count({
          where: { userId, questionBankId: bank.id },
        });
        const nextPercent =
          bank.totalQuestions > 0
            ? Math.min(100, Math.round((remainingCount / bank.totalQuestions) * 1000) / 10)
            : 0;
        await prisma.userQuestionBankEnrollment.updateMany({
          where: { userId, questionBankId: bank.id },
          data: { progressPercent: nextPercent },
        });
      })
    );
  }

  return { removedOrphans, updatedQuestions: upsertOps.length };
}
