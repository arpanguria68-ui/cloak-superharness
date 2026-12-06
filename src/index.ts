// SPDX-License-Identifier: AGPL-3.0-only
export { BatchJobManager, DatasetStore, type BatchJobStatus, type StoredDataset } from "./batch.js";
export { CloakState, AuditLog, Vault, TtlCache, hmacKey } from "./cache.js";
export { CloakEngine, type CloakSheetResult } from "./cloak.js";
export { classifyColumns, normalizeHeader, ontology } from "./context.js";
export { decodeAnswer, decodePayload, decodeText, decodeValue } from "./decoder.js";
export { ENCODER_VERSION, derivePurposeKey, encodePayload, encodePrompt, encodeText, encodeTexts, encodeValue, verifyPayloadIntegrity } from "./encoder.js";
export { generateFakeForConcept, inferIndianStatePrefix } from "./fakes.js";
export {
  ingestAnyInput,
  normalizeTableCells,
  parseDelimitedText,
  parseJsonData,
  parsePlainTextData,
  parseSqlInsertDump,
  parseXlsxBuffer,
  parseXmlData,
  serializeToCsv,
  writeXlsxBuffer
} from "./formats.js";
export {
  DEFAULT_RULES,
  DETECTORS,
  evaluateText,
  GuardrailStore,
  guardRequest,
  guardResponse,
  scorePromptInjection,
  validateRules,
  type GuardFinding,
  type GuardReport,
  type GuardRule
} from "./guardrails.js";
export { computeRunMetrics, MetricsStore, type RunMetrics, type VariantSummary } from "./metrics.js";
export { callLmStudioEmbeddings, callLlmProvider, checkLmStudioHealth } from "./providers.js";
export { detectPrimaryConceptForValue, detectRegexHits, excelSerialToIso, ibanMod97Check, luhnCheck } from "./regex.js";
export { createApp, SAMPLE_CUSTOMERS_CSV, SAMPLE_ORDERS_CSV } from "./server.js";
export { DEFAULT_CHUNK_SIZE, rowsToArrowTable, sampleRows, streamArrowChunks } from "./stream.js";
export { runVariant1 } from "./variants/variant1.js";
export { runVariant2 } from "./variants/variant2.js";
export { runVariant3 } from "./variants/variant3.js";
export type * from "./types.js";
