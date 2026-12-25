import "dotenv/config";
import "./src/container.js";
import { workerTools } from "#flow-engine/tools";

export const flowWorker = await workerTools.startFlowWorker();
export default flowWorker;
