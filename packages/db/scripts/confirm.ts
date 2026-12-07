import { createInterface } from "node:readline/promises";

/** One exact typed answer from the operator; the connection string is never shown. */
export async function ask(question: string): Promise<string> {
  const readline = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return await readline.question(question);
  } finally {
    readline.close();
  }
}
