import "dotenv/config";
import "./src/container.js";
import { startFlowWorker } from "#flow-engine/tools";

export const flowWorker = await startFlowWorker();
export default flowWorker;
