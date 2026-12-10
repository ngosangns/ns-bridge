// Minimal ambient declarations so `tsc` does not need OpenCode installed.
// At build time the specifier stays external: OpenCode's server serves
// `@opencode/plugin` to its plugins in-process.
declare module "@opencode/plugin" {
  type Brand<T extends string> = string & { readonly __brand: T };
  export type ProviderID = Brand<"Provider.ID">;
  export type ModelID = Brand<"Model.ID">;

  export interface ModelVariant {
    id: string;
    settings?: Record<string, unknown>;
    headers?: Record<string, string>;
    body?: Record<string, unknown>;
  }

  export interface ModelInfo {
    id: ModelID;
    providerID: ProviderID;
    name: string;
    capabilities: { tools: boolean; input: readonly string[]; output: readonly string[]; temperature?: boolean };
    variants: readonly ModelVariant[];
    limit: { context: number; input?: number; output: number };
    [key: string]: unknown;
  }

  export interface ProviderInfo {
    id: ProviderID;
    name: string;
    activation: string;
    package: string;
    settings?: Record<string, unknown>;
    [key: string]: unknown;
  }

  export interface ProviderEditor {
    add(input: { info: ProviderInfo; models: readonly ModelInfo[] }): void;
  }

  export interface PluginContext {
    provider: {
      transform(callback: (editor: ProviderEditor) => void): Promise<unknown>;
      reload(): Promise<void>;
    };
  }

  export const Provider: {
    ID: { make(value: string): ProviderID };
    Info: { empty(id: ProviderID): ProviderInfo };
  };
  export const Model: {
    ID: { make(value: string): ModelID };
    Info: { default(providerID: ProviderID, id: ModelID): ModelInfo };
  };
  export const Plugin: {
    define(definition: {
      id: string;
      setup(ctx: PluginContext): void | (() => void | Promise<void>) | Promise<void | (() => void | Promise<void>)>;
    }): unknown;
  };
}
