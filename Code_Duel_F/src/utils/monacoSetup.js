import { loader } from '@monaco-editor/react';
import * as monaco from 'monaco-editor';
import editorWorker from 'monaco-editor/esm/vs/editor/editor.worker?worker';

// Ensure Vite serves Monaco workers locally with zero external CDN requests
if (typeof self !== 'undefined' && !self.MonacoEnvironment) {
  self.MonacoEnvironment = {
    getWorker() {
      return new editorWorker();
    },
  };
}

loader.config({ monaco });

const PREFERRED_LANG_KEY = 'codeduel:preferred_lang';

export function defineCodeDuelTheme(monacoInstance) {
  monacoInstance.editor.defineTheme('codeduel-dark', {
    base: 'vs-dark',
    inherit: true,
    rules: [],
    colors: {
      'editor.background': '#08080f',
      'editor.lineHighlightBackground': '#ffffff08',
    },
  });
}

export function bindEditorShortcuts(editor, monacoInstance, { onRunRef, onSubmitRef }) {
  editor.addCommand(monacoInstance.KeyMod.CtrlCmd | monacoInstance.KeyCode.Enter, () => {
    onRunRef?.current?.();
  });
  editor.addCommand(
    monacoInstance.KeyMod.CtrlCmd | monacoInstance.KeyMod.Shift | monacoInstance.KeyCode.Enter,
    () => {
      onSubmitRef?.current?.();
    }
  );
}

/**
 * Parses C/C++/Java/Python compiler error output into Monaco marker diagnostics.
 */
export function parseCompileErrorMarkers(compileErrorText, language) {
  if (!compileErrorText || typeof compileErrorText !== 'string') return [];

  const markers = [];
  const lines = compileErrorText.split('\n');

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];

    // C / C++ GCC/Clang: main.cpp:12:5: error: expected ';' before '}'
    const cppMatch = line.match(/^(?:.*?):(\d+):(?:(\d+):)?\s*(fatal error|error|warning):\s*(.+)$/i);
    if (cppMatch && (language === 'cpp' || language === 'c' || language === 'java')) {
      const lineNum = Math.max(1, Number(cppMatch[1]));
      const colNum = Math.max(1, Number(cppMatch[2] || 1));
      const severityStr = cppMatch[3].toLowerCase();
      markers.push({
        severity:
          severityStr === 'warning'
            ? monaco.MarkerSeverity.Warning
            : monaco.MarkerSeverity.Error,
        startLineNumber: lineNum,
        startColumn: colNum,
        endLineNumber: lineNum,
        endColumn: colNum + 12,
        message: cppMatch[4].trim(),
      });
      continue;
    }

    // Java javac: Main.java:8: error: cannot find symbol
    const javaMatch = line.match(/^[^:\n]+\.java:(\d+):\s*error:\s*(.+)$/i);
    if (javaMatch && language === 'java') {
      const lineNum = Math.max(1, Number(javaMatch[1]));
      markers.push({
        severity: monaco.MarkerSeverity.Error,
        startLineNumber: lineNum,
        startColumn: 1,
        endLineNumber: lineNum,
        endColumn: 120,
        message: javaMatch[2].trim(),
      });
      continue;
    }

    // Python py_compile: File "main.py", line 4
    const pyMatch = line.match(/File\s+".*?",\s+line\s+(\d+)/i);
    if (pyMatch && language === 'python') {
      const lineNum = Math.max(1, Number(pyMatch[1]));
      const detail = lines.slice(i + 1, i + 4).find((l) => /SyntaxError|IndentationError|Error:/i.test(l));
      markers.push({
        severity: monaco.MarkerSeverity.Error,
        startLineNumber: lineNum,
        startColumn: 1,
        endLineNumber: lineNum,
        endColumn: 120,
        message: detail ? detail.trim() : 'Python syntax error',
      });
    }
  }

  return markers;
}

export function applyCompileMarkers(editor, monacoInstance, compileErrorText, language) {
  if (!editor || !monacoInstance) return;
  const model = editor.getModel();
  if (!model) return;
  const markers = parseCompileErrorMarkers(compileErrorText, language);
  monacoInstance.editor.setModelMarkers(model, 'codeduel-compiler', markers);
}

export function getPreferredLanguage(fallback = 'cpp') {
  try {
    return localStorage.getItem(PREFERRED_LANG_KEY) || fallback;
  } catch {
    return fallback;
  }
}

export function setPreferredLanguage(lang) {
  try {
    if (lang) localStorage.setItem(PREFERRED_LANG_KEY, lang);
  } catch {
    /* ignore storage quota/privacy errors */
  }
}

function draftKey(scopeKey, lang) {
  return `codeduel:draft:${scopeKey}:${lang}`;
}

export function loadCodeDraft(scopeKey, lang) {
  if (!scopeKey || !lang) return null;
  try {
    return localStorage.getItem(draftKey(scopeKey, lang));
  } catch {
    return null;
  }
}

export function saveCodeDraft(scopeKey, lang, code) {
  if (!scopeKey || !lang || typeof code !== 'string') return;
  try {
    localStorage.setItem(draftKey(scopeKey, lang), code);
  } catch {
    /* ignore quota errors */
  }
}

export function clearCodeDraft(scopeKey, lang) {
  if (!scopeKey || !lang) return;
  try {
    localStorage.removeItem(draftKey(scopeKey, lang));
  } catch {
    /* ignore */
  }
}
