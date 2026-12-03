import "dotenv/config";
import { randomUUID } from "node:crypto";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";
import { createTaskAgent } from "./agent.js";

const prompt = readline.createInterface({ input, output });
const agent = await createTaskAgent();

try {
    const threadId = randomUUID();
    let question = "can you please help me";

    while (question !== "q") {
        const { reply, modelUsed } = await agent.invoke(question, threadId);
        console.log(`[${modelUsed}] ${reply}`);
        question = (await prompt.question("please ask your question or type q to exit:\n")).trim();
    }
} finally {
    prompt.close();
    await agent.close();
}
