import type { Alert, Machine } from './config.ts';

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
  /** Prompt tokens read per second since the previous poll, all models together. */
  read: number | null;
  /** Requests being served or waiting for a place, all models together. */
  requests: number | null;
}
export interface Progress {
  phase: 'reading' | 'writing';
  promptTokens: number;
  promptDone: number;
  written: number;
}
/** An engine installed on a server: the program that runs the models, for one kind of hardware. */
export interface Engine {
  recipe: string;
  backend: string;
  /** Names to show: "llama.cpp" on "Vulkan". */
  name: string;
  on: string;
  version: string | null;
  updateNeeded: boolean;
}
/** What a server is made of, in the same words for every server. */
export interface Specs {
  cpu: string | null;
  cores: number | null;
  threads: number | null;
  gpus: { name: string; family: string | null }[];
  /** True when a GPU uses the machine's own RAM. */
  sharedMemory: boolean;
  npuFamily: string | null;
  os: string | null;
  osDetail: string | null;
  /** Bytes on the disk that holds the models. */
  diskFree: number | null;
  diskTotal: number | null;
  engines: Engine[];
}
export interface Inventory extends Omit<Specs, 'diskFree'> {
  version: string | null;
  hasNpu: boolean;
  ram: number | null;
  gpuMemory: number | null;
}
export interface LoadedModel {
  name: string;
  type: string;
  device: string;
  recipe: string;
  /** Null when the server does not say which of its engines runs the model. */
  engine: Engine | null;
  status: string;
  pinned: boolean;
  busy: boolean;
  contextTokens: number | null;
  launchOptions?: { context: number | null; parallel: number | null };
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
  running: number;
  waiting: number | null;
  progress: Progress | null;
}
export interface NodeState {
  group?: string;
  tags?: string[];
  id: string;
  name: string;
  production: string | null;
  /** From the configuration; null when it is not written there. */
  machine: Machine | null;
  /** Conditions the page warns about on this server. */
  alerts: Alert[];
  requiredModels: string[];
  online: boolean;
  /** Epoch ms of the last good answer. */
  lastSeen: number | null;
  error: string | null;
  version: string | null;
  specs: Specs | null;
  gpuMemTotal: number | null;
  gpuCapacity?: { name: string; total: number | null; used: number | null }[];
  ramTotal: number | null;
  hasNpu: boolean;
  /** False when the server says that none of its backends can run on this NPU. */
  npuUsable: boolean;
  meters: Meters;
  models: LoadedModel[];
  /** True when an administrator lets this console give orders to the server. */
  commands: boolean;
  /** The order under way. */
  command: { action: string; model: string; who: string; since: number } | null;
}
/** An order given from this console, and how it ended. */
export interface CommandRecord {
  t: number;
  node: string;
  model: string;
  action: string;
  who: string;
  /** Null while it is under way. */
  ended: number | null;
  error: string | null;
}
export interface CatalogModel {
  name: string;
  type: string;
  sizeGb: number | null;
  nodes: string[];
}
/** Speeds a model really reached while writing its answers on one server, in tokens per second. */
export interface Speed {
  node: string;
  model: string;
  /** The median, which one odd answer does not move. */
  typical: number;
  best: number;
  answers: number;
  /** Median seconds to first token, if reported for the qualifying answers. */
  ttft: number | null;
  ttftAnswers: number;
  tpsP95: number;
  tpsP99: number;
  ttftP95: number | null;
  ttftP99: number | null;
  trend: { speed: Change | null; latency: Change | null };
  last: number;
}
export interface Change { recent: number; baseline: number; percent: number }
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
