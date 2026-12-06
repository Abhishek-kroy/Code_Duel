const { compileSubmission } = require('./compileHelper');

/**
 * Syntax-checks Python submissions (`-m py_compile`) inside an isolated Docker
 * container (or host fallback) and prepares the submission workspace.
 */
async function compilePython(code) {
  const pythonPath = process.env.PYTHON_PATH || 'python';

  return compileSubmission({
    language: 'python',
    filename: 'main.py',
    code,
    dockerCompile: () => ({
      command: 'python3',
      args: ['-m', 'py_compile', '/work/main.py'],
    }),
    hostCompile: ({ sourcePath }) => ({
      command: pythonPath,
      args: ['-m', 'py_compile', sourcePath],
    }),
    onSuccess: ({ isDocker, sourcePath }) => ({
      scriptPath: isDocker ? '/work/main.py' : sourcePath,
    }),
  });
}

module.exports = compilePython;
