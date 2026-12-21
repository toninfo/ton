import { join } from "node:path";

export function getOntologyDir(agentDir: string): string {
	return join(agentDir, "ontology");
}

export function getOntologyPath(agentDir: string): string {
	return join(getOntologyDir(agentDir), "entities.json");
}

export function getOntologyHistoryDir(agentDir: string): string {
	return join(getOntologyDir(agentDir), "history");
}
