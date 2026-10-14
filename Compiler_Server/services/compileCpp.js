const fs = require("fs");
const path = require("path");
const { exec } = require("child_process");
const crypto = require("crypto");
const { getEffectiveSandboxMode, compileInContainer } = require("./sandbox");

/**
 * services/compileCpp.js
 *
 * Compiles untrusted C++ submissions.
 *
 * Execution Modes:
 * 1. Docker Mode (Production Standard):
 *    Compiles inside the isolated `codeduel-sandbox-cpp` container.
 *    Any compiler exploits, malicious header expansions, or #include /dev/urandom
 *    are trapped inside the container namespace and cannot harm the host OS.
 * 2. Process Mode (Fallback / Local Dev):
 *    Compiles using the host g++ toolchain.
 */
async function compileCpp(code) {
    const submissionId = crypto.randomUUID();
    const submissionDir = path.join(
        __dirname,
        "..",
        "temp",
        submissionId
    );

    console.log(`🔨 [compileCpp] Creating temporary submission directory: "${submissionDir}"`);
    fs.mkdirSync(submissionDir, {
        recursive: true
    });

    const cppPath = path.join(
        submissionDir,
        "main.cpp"
    );

    console.log(`🔨 [compileCpp] Writing code to file: "${cppPath}"`);
    fs.writeFileSync(cppPath, code);

    const sandboxMode = getEffectiveSandboxMode();

    // ── 1. Docker Sandbox Compilation ──────────────────────────────────────────
    if (sandboxMode === 'docker') {
        const containerCppPath = `/temp/${submissionId}/main.cpp`;
        const containerExePath = `/temp/${submissionId}/main`;
        const compileCmd = `g++ -std=c++17 "${containerCppPath}" -o "${containerExePath}"`;

        console.log(`🔨 [compileCpp] Compiling C++ inside Docker container: \`${compileCmd}\``);
        const result = await compileInContainer({
            language: 'cpp',
            compileCmd,
        });

        if (!result.success) {
            return {
                success: false,
                verdict: result.verdict || "Compile Error",
                output: result.output,
            };
        }

        console.log(`🔨 [compileCpp] Docker compilation passed! Binary ready at: "${containerExePath}"`);
        return {
            success: true,
            exePath: containerExePath,
            hostExePath: path.join(submissionDir, "main"),
            submissionDir,
            submissionId,
        };
    }

    // ── 2. Host Process Compilation (Fallback) ──────────────────────────────────
    return new Promise((resolve) => {
        const exePath = path.join(
            submissionDir,
            process.platform === "win32" ? "main.exe" : "main"
        );

        const gxxPath = process.env.GXX_PATH || "g++";
        const compileCmd = `"${gxxPath}" -std=c++17 "${cppPath}" -o "${exePath}"`;
        console.log(`🔨 [compileCpp] Using host compiler: "${gxxPath}". Executing: \`${compileCmd}\``);

        const gxxBinDir = path.dirname(gxxPath);
        const childEnv = { ...process.env };
        const pathKey = Object.keys(childEnv).find(k => k.toUpperCase() === "PATH") || "PATH";
        childEnv[pathKey] = gxxBinDir + path.delimiter + (childEnv[pathKey] || "");

        exec(
            compileCmd,
            { env: childEnv },
            (compileErr, stdout, stderr) => {
                console.log(`🔨 [compileCpp] g++ stdout: "${stdout || '(empty)'}"`);
                console.log(`🔨 [compileCpp] g++ stderr: "${stderr || '(empty)'}"`);

                if (compileErr) {
                    console.error("ERROR CODE:", compileErr.code);
                    console.error("ERROR MESSAGE:", compileErr.message);
                    console.error("STDOUT:", stdout);
                    console.error("STDERR:", stderr);
                    console.error("FULL ERROR:", compileErr);

                    return resolve({
                        success: false,
                        verdict: "Compile Error",
                        output: stderr || compileErr.message,
                    });
                }

                console.log(`🔨 [compileCpp] Host compilation passed! Executable generated at: "${exePath}"`);
                resolve({
                    success: true,
                    exePath,
                    submissionDir,
                    submissionId,
                });
            }
        );
    });
}

module.exports = compileCpp;