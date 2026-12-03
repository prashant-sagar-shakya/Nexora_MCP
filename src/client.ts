import "dotenv/config";
import { Client } from "@prefecthq/fastmcp-ts/client";
import { TaskPriority, TaskStatus } from "./db/schema.js";

export const MCP_SERVER_URL = process.env.MCP_SERVER_URL ?? "http://localhost:3000/mcp";

export const createMcpClient = async (url = MCP_SERVER_URL) => {
    const auth = process.env.MCP_API_KEY?.trim();
    return Client.connect(url, auth ? { auth } : undefined);
};

export const client = await createMcpClient();

export const createTaskUsingMCP = async () => {
    return client.callTool("create-task", {
        title: "MCP Server in 1 hour",
        description: "Need to finish the MCP Server in 1 hour",
        status: "todo",
        priority: "medium",
    });
};

export const updateTaskDetailsUsingMCP = async (
    id: string,
    title: string,
    description: string,
    status: (typeof TaskStatus.enumValues)[number],
    priority: (typeof TaskPriority.enumValues)[number],
) => {
    return client.callTool("update-task", { id, title, description, status, priority });
};

export const deleteTaskUsingMCP = async (id: string) => {
    return client.callTool("delete-task", { id });
};

export const getAllTasksUsingMCP = async () => {
    try {
        const result = await client.callTool("get-tasks");
        const tasks = result.structuredContent;
        console.log(tasks);
        return tasks;
    } catch (error) {
        console.log(error);
        return null;
    }
};

export const getToolsFromMCPServer = async () => {
    const tools = await client.listTools();
    if (!tools) {
        console.log("No tools found");
        return [];
    }
    const allTools = tools.map((tool) => tool.name);
    console.log(allTools);
    return allTools;
};
