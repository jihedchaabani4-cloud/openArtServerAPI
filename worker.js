import "dotenv/config";
import "./src/container.js";
import { startGenerationWorker } from "#generation/tools";

export const worker = await startGenerationWorker();
export default worker;
