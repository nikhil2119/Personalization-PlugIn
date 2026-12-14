/**
 * Developer Personalization — history-based learning public API.
 */

export {
  learningSignalsKey,
  readLearningSignals,
  writeLearningSignals,
  extractPromptFeedback,
  classifyCommitMessages,
  analyzeRepositoryHistory,
  registerLearningHooks,
  learnPreferences,
  type LearningSignals,
  type RepoHistoryAnalysis,
  type LearnPreferencesOptions,
  type LearningReport,
} from './analyzer.js';
