import { NextRequest, NextResponse } from 'next/server';
import { getAuthenticatedUser } from '@/lib/auth';
import { reconcileUserProgress } from '@/lib/progress-sync';

export async function POST(req: NextRequest) {
  try {
    const authUser = await getAuthenticatedUser(req);
    if (!authUser) {
      return NextResponse.json({
        ok: true,
        isGuest: true,
        removedOrphans: 0,
        updatedQuestions: 0,
        message: 'Đã làm mới dữ liệu cục bộ trên trình duyệt!',
      });
    }

    const body = await req.json().catch(() => ({}));
    const questionBankId =
      body?.questionBankId && body.questionBankId !== 'all'
        ? String(body.questionBankId)
        : undefined;

    const result = await reconcileUserProgress(authUser.userId, { questionBankId });

    return NextResponse.json({
      ok: true,
      ...result,
      message:
        result.removedOrphans > 0
          ? `Đã đồng bộ lại! Đã gỡ ${result.removedOrphans} câu dư thừa và cập nhật ${result.updatedQuestions} câu đã làm.`
          : `Đã đồng bộ lại toàn bộ ${result.updatedQuestions} câu đã làm chính xác.`,
    });
  } catch (error) {
    console.error('Progress sync error:', error);
    return NextResponse.json(
      { error: 'Lỗi đồng bộ lại tiến độ học tập' },
      { status: 500 }
    );
  }
}
