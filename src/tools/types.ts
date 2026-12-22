// Each MCP tool: a JSON Schema for inputs + a handler that returns the
// shape MCP expects (`content` array, each block typed).
//
// We keep handlers small and uniform — they always return either a JSON
// payload or a friendly error message. The actual HTTP work lives in
// client.ts. Tool descriptions are tuned for LLM consumption: lead with
// the verb, mention the resource, hint at when to use it.

import type { RareCloudClient } from '../client.js';

// MCP tool annotations (hints the client may surface to the user, e.g. to
// auto-approve reads or to warn before a destructive call). Every tool carries
// them: the read factories set readOnlyHint, and writeTool derives the write
// hints from the tool's safety classification (see factories.ts).
export interface ToolAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties: Record<string, unknown>;
    required?: string[];
    additionalProperties?: boolean;
  };
  annotations: ToolAnnotations;
  /**
   * A tool that returns a credential: where it is in the API's answer, as paths
   * under `data`. Not sent to the MCP client; the API's contract test reads it.
   */
  secretFields?: readonly string[];
  handler: (
    client: RareCloudClient,
    args: Record<string, unknown>,
  ) => Promise<ToolCallResult>;
}

export interface ToolCallResult {
  content: Array<
    | { type: 'text'; text: string }
    | { type: 'resource'; resource: { uri: string; mimeType?: string; text?: string } }
  >;
  isError?: boolean;
}

// Helper: wrap JSON in a text block (the de-facto MCP convention until
// structured outputs land in the spec).
export function jsonResult(data: unknown): ToolCallResult {
  return {
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
  };
}

// Helper: emit a raw string as a single plain-text content block, verbatim —
// no JSON encoding. Used for endpoints that hand back a credential document
// (kubeconfig YAML) the agent should pass straight to kubectl, not a wrapped
// object. Distinct from jsonResult, which JSON.stringifies its argument.
export function textResult(text: string): ToolCallResult {
  return {
    content: [{ type: 'text', text }],
  };
}

export function errorResult(message: string): ToolCallResult {
  return {
    content: [{ type: 'text', text: `Error: ${message}` }],
    isError: true,
  };
}
