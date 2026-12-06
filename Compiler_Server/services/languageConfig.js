// languageConfig.js
// Central registry mapping a language key to:
//   compile(code)    → Promise<compileResult>
//   command(result)  → string  (executable command path inside container or on host)
//   args(result)     → Array<string> (command line arguments)

const compileC      = require('./compileC');
const compileCpp    = require('./compileCpp');
const compileJava   = require('./compileJava');
const compilePython = require('./compilePython');

const LANGUAGES = {
  c: {
    compile: compileC,
    command: (result) => result.exePath,
    args: () => [],
  },

  cpp: {
    compile: compileCpp,
    command: (result) => result.exePath,
    args: () => [],
  },

  java: {
    compile: compileJava,
    // Inside Docker container use container's `java`; on host use JAVA_PATH or `java`
    command: (result) => (result.containerName ? 'java' : (process.env.JAVA_PATH || 'java')),
    args: (result) => ['-Xmx256m', '-cp', result.classDir, result.className],
  },

  python: {
    compile: compilePython,
    // Inside python:3.11-slim container executable is `python3`
    command: (result) => (result.containerName ? 'python3' : (process.env.PYTHON_PATH || 'python')),
    args: (result) => [result.scriptPath],
  },
};

/**
 * Returns { compile, command, args } for the given language key.
 * Throws if the language is unsupported.
 */
function getLanguageConfig(language) {
  const key = (language || '').toLowerCase().trim();
  const config = LANGUAGES[key];
  if (!config) {
    throw new Error(
      `Unsupported language: "${language}". Supported: ${Object.keys(LANGUAGES).join(', ')}`
    );
  }
  return config;
}

module.exports = { getLanguageConfig, SUPPORTED_LANGUAGES: Object.keys(LANGUAGES) };
