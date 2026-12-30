import fs from "fs";
import readline from "readline/promises";

/**
 * Processes nonblank lines from a text file or interactive input.
 * File input skips lines that equal "#" or start with "# ".
 * Interactive input stops on "quit" or "exit", ignoring case and surrounding whitespace.
 * @param interactivePrompt Prompt to present to user.
 * @param inputFileName Input text file name, if any.
 * @param processRequest Async callback that receives each request without its line ending but otherwise unchanged.
 */
export async function processRequests(interactivePrompt: string, inputFileName: string | undefined, processRequest: (request: string) => Promise<void>) {
    if (inputFileName) {
        const content = await fs.promises.readFile(inputFileName, "utf-8");
        // Drop a byte order mark at the start of the file, so a first line such as "# ..." is still a comment.
        const lines = content.replace(/^\uFEFF/, "").split(/\r?\n/);
        for (const line of lines) {
            if (line.trim().length && line !== "#" && !line.startsWith("# ")) {
                console.log(interactivePrompt + line);
                await processRequest(line);
            }
        }
    }
    else {
        const stdio = readline.createInterface({ input: process.stdin, output: process.stdout });
        // Iterating the interface buffers lines that arrive while a request is running and ends on EOF.
        // Track closing, since EOF can arrive mid-request and prompt() throws on a closed interface.
        // Track pausing too: the iterator pauses input when its buffer fills, and prompt() would resume it.
        let closed = false;
        let paused = false;
        stdio.once("close", () => closed = true);
        stdio.on("pause", () => paused = true);
        stdio.on("resume", () => paused = false);
        stdio.setPrompt(interactivePrompt);
        stdio.prompt();
        for await (const input of stdio) {
            const normalized = input.trim().toLowerCase();
            if (normalized === "quit" || normalized === "exit") {
                break;
            }
            else if (normalized.length) {
                await processRequest(input);
            }
            if (!closed && !paused) {
                stdio.prompt();
            }
        }
        stdio.close();
    }
}
