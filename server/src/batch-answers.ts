import { Question, UserProgress } from './models.js';
import { checkAnswer } from './scoring.js';
import { shouldAdvancePdfBookmark } from './pdf-bookmark.js';

export type BatchAnswer = { questionId: string; selectedOption: string | null; timeTakenMs?: number; answeredAt?: string };

/** Parses the answers array sent with /complete. Invalid rows are dropped; the last row per question wins. */
export function parseBatchAnswers(raw: unknown): BatchAnswer[] {
  if (!Array.isArray(raw)) return [];
  const byId = new Map<string, BatchAnswer>();
  for (const row of raw.slice(0, 500)) {
    if (!row || typeof row !== 'object') continue;
    const { questionId, selectedOption, timeTakenMs, answeredAt } = row as any;
    if (typeof questionId !== 'string' || !/^[a-f0-9]{24}$/i.test(questionId)) continue;
    const option = selectedOption == null ? null : String(selectedOption);
    if (option !== null && !/^[A-D]$/.test(option)) continue;
    const time = Number.isFinite(timeTakenMs) && timeTakenMs >= 0 ? Math.min(timeTakenMs, 86400000) : 0;
    const at = typeof answeredAt === 'string' && !Number.isNaN(Date.parse(answeredAt)) ? answeredAt : undefined;
    byId.set(questionId, { questionId, selectedOption: option, timeTakenMs: time, answeredAt: at });
  }
  return [...byId.values()];
}

/**
 * Applies a whole session's answers in one pass (one questions query, one progress save).
 * Mirrors the per-question /answer and /skip endpoints so results are identical.
 */
export async function applyBatchAnswers(s: any, userId: string, answers: BatchAnswer[]) {
  const sessionIds = new Set((s.questionIds as any[]).map(id => String(id)));
  const rows = answers.filter(a => sessionIds.has(a.questionId));
  if (!rows.length) return;
  const questions = await Question.find({ _id: { $in: rows.map(r => r.questionId) } }).lean();
  const byId = new Map<string, any>(questions.map((q: any) => [String(q._id), q]));
  const progress: any = await UserProgress.findOneAndUpdate({ userId }, { $setOnInsert: { questions: [] } }, { upsert: true, new: true });
  const isMock = s.settings?.mode === 'mock';
  const reviewIds = new Set((s.reviewQuestionIds || []).map((id: any) => String(id)));
  const now = Date.now();
  for (const a of rows) {
    const q = byId.get(a.questionId);
    if (!q) continue;
    const answeredAt = a.answeredAt ? new Date(a.answeredAt) : new Date(now);
    const existing = s.answers.find((x: any) => String(x.questionId) === a.questionId);
    const stat: any = progress.questions.find((x: any) => String(x.questionId) === a.questionId);
    if (existing) {
      if (!isMock || !a.selectedOption) continue;
      const before = !!existing.isCorrect;
      existing.selectedOption = a.selectedOption;
      existing.isCorrect = checkAnswer(a.selectedOption, q.correctOption);
      existing.timeTakenMs = a.timeTakenMs;
      if (stat && before !== existing.isCorrect) stat.correctCount = Math.max(0, (stat.correctCount || 0) + (existing.isCorrect ? 1 : -1));
      continue;
    }
    if (!a.selectedOption) {
      s.answers.push({ questionId: q._id, isCorrect: null, timeTakenMs: a.timeTakenMs, answeredAt });
    } else {
      const isCorrect = checkAnswer(a.selectedOption, q.correctOption);
      const firstEverAttempt = !stat || (stat.attempts || 0) === 0;
      s.answers.push({ questionId: q._id, selectedOption: a.selectedOption, firstSelectedOption: a.selectedOption, firstIsCorrect: firstEverAttempt ? isCorrect : undefined, isFirstAttempt: firstEverAttempt || undefined, isCorrect, timeTakenMs: a.timeTakenMs, answeredAt });
      if (stat) { stat.attempts++; if (isCorrect) stat.correctCount++; stat.lastAnsweredAt = answeredAt; }
      else progress.questions.push({ questionId: q._id, attempts: 1, correctCount: isCorrect ? 1 : 0, lastAnsweredAt: answeredAt, reviewAt: isCorrect || isMock ? undefined : new Date(now + 86400000), reviewStage: 0, reviewCorrectCount: 0 });
      if (!isMock && stat && stat.reviewAt && stat.reviewAt <= new Date(now)) {
        const days = [1, 3, 7][Math.min((stat.reviewStage || 0) + 1, 2)];
        if (isCorrect) {
          stat.reviewCorrectCount = (stat.reviewCorrectCount || 0) + 1;
          if (stat.reviewCorrectCount >= 2) stat.reviewAt = undefined;
          else { stat.reviewAt = new Date(now + days * 86400000); stat.reviewStage = Math.min((stat.reviewStage || 0) + 1, 2); }
        } else { stat.reviewAt = new Date(now + days * 86400000); stat.reviewStage = Math.min((stat.reviewStage || 0) + 1, 2); stat.reviewCorrectCount = 0; }
      } else if (!isMock && stat && !isCorrect && !stat.reviewAt) { stat.reviewAt = new Date(now + 86400000); stat.reviewStage = 0; stat.reviewCorrectCount = 0; }
    }
    if (s.settings?.order === 'pdf' && !s.settings.onlyWrong && !s.settings.savedOnly && !reviewIds.has(a.questionId) && shouldAdvancePdfBookmark(progress.lastPdfOrder, q.pdfOrder)) {
      progress.lastPdfQuestionNumber = q.questionNumber; progress.lastPdfSourcePage = q.sourcePage || 0; progress.lastPdfOrder = q.pdfOrder || 0;
    }
  }
  await progress.save();
}
