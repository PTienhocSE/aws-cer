import { NextRequest, NextResponse } from 'next/server';
import { prisma } from '@/lib/prisma';
import { getAuthenticatedUser } from '@/lib/auth';

interface LocalProgressEntry {
  attempts?: number;
  correctAttempts?: number;
  incorrectAttempts?: number;
  lastAnswerCorrect?: boolean | null;
  masteryStatus?: string;
  lastReviewedAt?: string | null;
}

interface QuestionsQueryParams {
  questionBankId?: string | null;
  domainId?: string | null;
  difficulty?: string | null;
  status?: string;
  search?: string | null;
  page?: number;
  limit?: number;
  localProgress?: Record<string, LocalProgressEntry> | null;
}

async function handleQuestionsQuery(req: NextRequest, input: QuestionsQueryParams) {
  const authUser = await getAuthenticatedUser(req);
  const userId = authUser?.userId || null;

  let activeBankId = input.questionBankId || authUser?.activeQuestionBankId || null;

  if (!activeBankId) {
    if (userId) {
      const enrolled = await prisma.userQuestionBankEnrollment.findFirst({
        where: { userId },
        orderBy: { enrolledAt: 'desc' },
      });
      if (enrolled) {
        activeBankId = enrolled.questionBankId;
      }
    }
    if (!activeBankId) {
      const defaultBank = await prisma.questionBank.findFirst({ where: { status: 'PUBLISHED' } });
      activeBankId = defaultBank?.id || null;
    }
  }

  const domainId = input.domainId || null;
  const difficulty = input.difficulty || null;
  const status = input.status || 'ALL';
  const search = input.search || null;
  const page = Math.max(1, Number(input.page) || 1);
  const limit = Math.min(100, Math.max(1, Number(input.limit) || 10));
  const skip = (page - 1) * limit;

  const where: any = {};
  if (activeBankId) {
    where.questionBankId = activeBankId;
  }
  if (domainId) where.domainId = domainId;
  if (difficulty) where.difficulty = difficulty;

  if (search) {
    where.OR = [
      { questionText: { contains: search, mode: 'insensitive' } },
      { explanationText: { contains: search, mode: 'insensitive' } },
    ];
  }

  // Unauthenticated visitor: rely STRICTLY on localProgress passed from this browser's localStorage
  if (!userId) {
    const localMap = input.localProgress && typeof input.localProgress === 'object' ? input.localProgress : {};
    const localIds = Object.keys(localMap);
    const localCorrectIds = localIds.filter((id) => localMap[id]?.lastAnswerCorrect === true);
    const localIncorrectIds = localIds.filter((id) => localMap[id]?.lastAnswerCorrect === false);

    if (status === 'ANSWERED') {
      where.id = localIds.length > 0 ? { in: localIds } : 'unauthenticated-no-matches';
    } else if (status === 'UNANSWERED') {
      if (localIds.length > 0) {
        where.id = { notIn: localIds };
      }
    } else if (status === 'CORRECT') {
      where.id = localCorrectIds.length > 0 ? { in: localCorrectIds } : 'unauthenticated-no-matches';
    } else if (status === 'INCORRECT') {
      where.id = localIncorrectIds.length > 0 ? { in: localIncorrectIds } : 'unauthenticated-no-matches';
    } else if (status === 'BOOKMARKED' || status === 'MASTERED' || status === 'HAS_NOTE') {
      where.id = 'unauthenticated-no-matches';
    }

    const [total, questions, bankLocalQuestions] = await Promise.all([
      prisma.question.count({ where }),
      prisma.question.findMany({
        where,
        skip,
        take: limit,
        select: {
          id: true,
          rawId: true,
          questionBankId: true,
          domainId: true,
          type: true,
          difficulty: true,
          questionText: true,
          explanationText: true,
          options: { select: { id: true, text: true, isCorrect: true } },
          domain: { select: { id: true, code: true, name: true } },
        },
        orderBy: [{ rawId: 'asc' }, { createdAt: 'desc' }],
      }),
      localIds.length > 0
        ? prisma.question.findMany({
            where: {
              ...(activeBankId ? { questionBankId: activeBankId } : {}),
              id: { in: localIds },
            },
            select: { id: true },
          })
        : Promise.resolve([]),
    ]);

    let statsAnswered = 0;
    let statsCorrect = 0;
    let statsIncorrect = 0;
    for (const q of bankLocalQuestions) {
      const entry = localMap[q.id];
      if (!entry) continue;
      statsAnswered++;
      if (entry.lastAnswerCorrect === true) statsCorrect++;
      else if (entry.lastAnswerCorrect === false) statsIncorrect++;
    }

    const formatted = questions.map((q) => {
      const localEntry = localMap[q.id];
      const userProgress = localEntry
        ? {
            masteryStatus: localEntry.masteryStatus || 'LEARNING',
            lastAnswerCorrect: Boolean(localEntry.lastAnswerCorrect),
            attempts: localEntry.attempts || 1,
            correctAttempts: localEntry.correctAttempts ?? (localEntry.lastAnswerCorrect ? 1 : 0),
            incorrectAttempts: localEntry.incorrectAttempts ?? (localEntry.lastAnswerCorrect ? 0 : 1),
            confidenceLevel: 3,
            lastReviewedAt: localEntry.lastReviewedAt || null,
          }
        : null;

      return {
        id: q.id,
        rawId: q.rawId,
        questionBankId: q.questionBankId,
        domainId: q.domainId,
        domainCode: q.domain.code,
        domainName: q.domain.name,
        type: q.type.toLowerCase(),
        difficulty: q.difficulty,
        question: q.questionText,
        explanation: q.explanationText,
        options: q.options,
        highlights: [],
        isBookmarked: false,
        userNote: '',
        userProgress,
      };
    });

    return NextResponse.json({
      questions: formatted,
      total,
      page,
      totalPages: Math.ceil(total / limit),
      stats: {
        answered: statsAnswered,
        correct: statsCorrect,
        incorrect: statsIncorrect,
        bookmarked: 0,
      },
    });
  }

  // Authenticated user: load DB user progresses, bookmarks, and notes
  if (status === 'BOOKMARKED') {
    where.bookmarks = { some: { userId } };
  } else if (status === 'INCORRECT') {
    where.progresses = { some: { userId, lastAnswerCorrect: false } };
  } else if (status === 'CORRECT') {
    where.progresses = { some: { userId, lastAnswerCorrect: true } };
  } else if (status === 'MASTERED') {
    where.progresses = { some: { userId, masteryStatus: 'MASTERED' } };
  } else if (status === 'UNANSWERED') {
    where.progresses = { none: { userId } };
  } else if (status === 'ANSWERED') {
    where.progresses = { some: { userId } };
  } else if (status === 'HAS_NOTE') {
    where.notes = { some: { userId } };
  }

  const [total, questions, statsTotalAnswered, statsCorrect, statsIncorrect, statsBookmarked] =
    await Promise.all([
      prisma.question.count({ where }),
      prisma.question.findMany({
        where,
        skip,
        take: limit,
        select: {
          id: true,
          rawId: true,
          questionBankId: true,
          domainId: true,
          type: true,
          difficulty: true,
          questionText: true,
          explanationText: true,
          options: { select: { id: true, text: true, isCorrect: true } },
          domain: { select: { id: true, code: true, name: true } },
          bookmarks: { where: { userId }, select: { id: true } },
          notes: { where: { userId }, select: { content: true } },
          highlights: { where: { userId }, select: { id: true, selectedText: true, color: true } },
          progresses: {
            where: { userId },
            select: {
              masteryStatus: true,
              lastAnswerCorrect: true,
              attempts: true,
              correctAttempts: true,
              incorrectAttempts: true,
              confidenceLevel: true,
              lastReviewedAt: true,
            },
          },
        },
        orderBy: [{ rawId: 'asc' }, { createdAt: 'desc' }],
      }),
      prisma.userQuestionProgress.count({
        where: { userId, ...(activeBankId ? { questionBankId: activeBankId } : {}) },
      }),
      prisma.userQuestionProgress.count({
        where: { userId, lastAnswerCorrect: true, ...(activeBankId ? { questionBankId: activeBankId } : {}) },
      }),
      prisma.userQuestionProgress.count({
        where: { userId, lastAnswerCorrect: false, ...(activeBankId ? { questionBankId: activeBankId } : {}) },
      }),
      prisma.questionBookmark.count({
        where: { userId, ...(activeBankId ? { questionBankId: activeBankId } : {}) },
      }),
    ]);

  const formatted = questions.map((q) => {
    const isBookmarked = q.bookmarks.length > 0;
    const userNote = q.notes[0]?.content || '';
    const userProgress = q.progresses[0] || null;

    return {
      id: q.id,
      rawId: q.rawId,
      questionBankId: q.questionBankId,
      domainId: q.domainId,
      domainCode: q.domain.code,
      domainName: q.domain.name,
      type: q.type.toLowerCase(),
      difficulty: q.difficulty,
      question: q.questionText,
      explanation: q.explanationText,
      options: q.options,
      highlights: q.highlights || [],
      isBookmarked,
      userNote,
      userProgress,
    };
  });

  return NextResponse.json({
    questions: formatted,
    total,
    page,
    totalPages: Math.ceil(total / limit),
    stats: {
      answered: statsTotalAnswered,
      correct: statsCorrect,
      incorrect: statsIncorrect,
      bookmarked: statsBookmarked,
    },
  });
}

export async function GET(req: NextRequest) {
  try {
    const { searchParams } = new URL(req.url);
    return await handleQuestionsQuery(req, {
      questionBankId: searchParams.get('questionBankId'),
      domainId: searchParams.get('domainId'),
      difficulty: searchParams.get('difficulty'),
      status: searchParams.get('status') || 'ALL',
      search: searchParams.get('search'),
      page: parseInt(searchParams.get('page') || '1', 10),
      limit: parseInt(searchParams.get('limit') || '10', 10),
    });
  } catch (error) {
    console.error('Questions GET error:', error);
    return NextResponse.json({ error: 'Lỗi tải danh sách câu hỏi' }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const body = await req.json().catch(() => ({}));
    return await handleQuestionsQuery(req, {
      questionBankId: body.questionBankId,
      domainId: body.domainId,
      difficulty: body.difficulty,
      status: body.status || 'ALL',
      search: body.search,
      page: body.page ?? 1,
      limit: body.limit ?? 10,
      localProgress: body.localProgress ?? null,
    });
  } catch (error) {
    console.error('Questions POST error:', error);
    return NextResponse.json({ error: 'Lỗi tải danh sách câu hỏi' }, { status: 500 });
  }
}
