const { SUPPORTED_LANGUAGES } = require('../services/languageConfig');

const MAX_PROBLEM_ID_LEN   = Number(process.env.MAX_PROBLEM_ID_LENGTH)   || 128;
const MAX_CODE_LEN         = Number(process.env.MAX_CODE_LENGTH)         || 50_000;
const MAX_CUSTOM_INPUT_LEN = Number(process.env.MAX_CUSTOM_INPUT_LENGTH) || 32_768;

function validationError(res, message) {
  return res.status(400).json({
    success: false,
    verdict: 'Bad Request',
    message,
  });
}

/**
 * Express middleware enforcing strict types and length bounds on /run and /submit bodies.
 * Attaches normalized `req.validatedExec` on success.
 */
function validateExecutionBody({ allowCustomInput = false } = {}) {
  return function executionValidator(req, res, next) {
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return validationError(res, 'Request body must be a JSON object.');
    }

    const { problemId, code, language, customInput, roomId, matchId, matchType, submitCount } = body;

    if (typeof problemId !== 'string' || !problemId.trim()) {
      return validationError(res, 'problemId is required and must be a non-empty string.');
    }
    const cleanProblemId = problemId.trim();
    if (cleanProblemId.length > MAX_PROBLEM_ID_LEN || cleanProblemId.includes('..') || cleanProblemId.includes('/')) {
      return validationError(res, `problemId must be at most ${MAX_PROBLEM_ID_LEN} characters and must not contain path separators.`);
    }

    if (typeof code !== 'string' || !code.trim()) {
      return validationError(res, 'code is required and must be a non-empty string.');
    }
    if (code.length > MAX_CODE_LEN) {
      return validationError(res, `code exceeds maximum allowed length of ${MAX_CODE_LEN} characters.`);
    }

    const cleanLang = language === undefined || language === null
      ? 'cpp'
      : (typeof language === 'string' ? language.trim().toLowerCase() : null);

    if (!cleanLang || !SUPPORTED_LANGUAGES.includes(cleanLang)) {
      return validationError(
        res,
        `Unsupported language. Allowed values: ${SUPPORTED_LANGUAGES.join(', ')}.`
      );
    }

    let isCustom = false;
    let cleanCustomInput = null;
    if (allowCustomInput && customInput !== undefined && customInput !== null) {
      if (typeof customInput !== 'string') {
        return validationError(res, 'customInput must be a string.');
      }
      if (customInput.length > MAX_CUSTOM_INPUT_LEN) {
        return validationError(res, `customInput exceeds maximum allowed length of ${MAX_CUSTOM_INPUT_LEN} characters.`);
      }
      isCustom = true;
      cleanCustomInput = customInput;
    }

    if (roomId !== undefined && roomId !== null && typeof roomId !== 'string') {
      return validationError(res, 'roomId must be a string when provided.');
    }
    if (matchId !== undefined && matchId !== null && typeof matchId !== 'string') {
      return validationError(res, 'matchId must be a string when provided.');
    }
    if (matchType !== undefined && matchType !== null && !['public', 'private'].includes(matchType)) {
      return validationError(res, 'matchType must be either "public" or "private".');
    }

    let cleanSubmitCount = 1;
    if (submitCount !== undefined && submitCount !== null) {
      const parsed = Number(submitCount);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 10_000) {
        return validationError(res, 'submitCount must be a positive integer.');
      }
      cleanSubmitCount = parsed;
    }

    req.validatedExec = {
      problemId: cleanProblemId,
      code,
      language: cleanLang,
      isCustom,
      customInput: cleanCustomInput,
      roomId: roomId ? roomId.trim() : null,
      matchId: matchId ? matchId.trim() : null,
      matchType: matchType || 'public',
      submitCount: cleanSubmitCount,
    };

    next();
  };
}

module.exports = {
  validateExecutionBody,
  MAX_PROBLEM_ID_LEN,
  MAX_CODE_LEN,
  MAX_CUSTOM_INPUT_LEN,
};
