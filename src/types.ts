/** `null` always means "the server did not say", never zero. */
export interface Meters {
  cpu: number | null;
  gpu: number | null;
  npu: number | null;
  gpuMem: number | null;
  /** RAM as the Lemonade process sees it: inside a container, only the container's. */
  ram: number | null;
  /** Tokens written per second, estimated by Lemonade from the streams running now. */
  tps: number | null;
}
export interface Progress {
  phase: 'reading' | 'writing';
  promptTokens: number;
  promptDone: number;
  written: number;
}
export interface LoadedModel {
  name: string;
  type: string;
  device: string;
  recipe: string;
  status: string;
  pinned: boolean;
  busy: boolean;
  contextTokens: number | null;
  memoryGb: number | null;
  launch: string[];
  /** Seconds since the last use we saw happen; null until we see one. */
  idleSeconds: number | null;
  /** Seconds to the idle unload; null when it does not apply or is not known. */
  unloadsIn: number | null;
  /** True when the server unloads this model by itself after a pause. */
  unloadsWhenIdle: boolean;
  /** Tokens read per second since the previous poll, from the backend's own counters. */
  readRate: number | null;
  waiting: number | null;
  progress: Progress | null;
}
export interface NodeState {
  id: string;
  name: string;
  production: string | null;
  online: boolean;
  /** Epoch ms of the last good answer. */
  lastSeen: number | null;
  error: string | null;
  version: string | null;
  os: string | null;
  processor: string | null;
  gpuName: string | null;
  gpuMemTotal: number | null;
  ramTotal: number | null;
  hasNpu: boolean;
  /** False when the server says that none of its backends can run on this NPU. */
  npuUsable: boolean;
  meters: Meters;
  models: LoadedModel[];
}
export interface CatalogModel {
  name: string;
  type: string;
  sizeGb: number | null;
  nodes: string[];
}
export interface RequestRecord {
  t: number;
  node: string;
  model: string;
  /** Requests finished since the previous poll; the figures describe the last one. */
  count: number;
  promptTokens: number | null;
  outputTokens: number | null;
  tps: number | null;
  ttft: number | null;
}
