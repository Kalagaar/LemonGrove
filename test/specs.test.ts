import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cpuName, engineOf, engineVersion, gpuName, readEngines, readSpecs, systemName } from '../src/specs.ts';

test('the same kind of processor reads the same, whatever the system adds to its name', () => {
  assert.equal(cpuName('AMD Ryzen 9 7940HS w/ Radeon 780M Graphics'), 'AMD Ryzen 9 7940HS');
  assert.equal(cpuName('AMD RYZEN AI MAX+ 395 w/ Radeon 8060S (16 cores, 32 logical processors)'), 'AMD Ryzen AI Max+ 395');
  assert.equal(cpuName('AMD Ryzen 9 7950X 16-Core Processor'), 'AMD Ryzen 9 7950X');
  assert.equal(cpuName('Intel(R) Core(TM) Ultra 7 155H'), 'Intel Core Ultra 7 155H');
});

test('a GPU without a model name takes it from the processor it is part of', () => {
  const cpu = 'AMD Ryzen AI 9 HX 470 w/ Radeon 890M';
  assert.equal(gpuName('AMD Radeon Graphics (gfx1150)', cpu), 'AMD Radeon 890M');
  assert.equal(gpuName('AMD Radeon 780M (gfx1103)', cpu), 'AMD Radeon 780M', 'its own name wins');
  assert.equal(gpuName('AMD Radeon(TM) 8060S Graphics', null), 'AMD Radeon 8060S');
  assert.equal(gpuName('AMD Radeon Graphics', null), 'AMD Radeon', 'nothing is invented');
  assert.equal(gpuName('AMD Radeon Graphics', 'AMD Ryzen 7 5700G with Radeon Graphics'), 'AMD Radeon');
  assert.equal(gpuName('NVIDIA GeForce RTX 4090', cpu), 'NVIDIA GeForce RTX 4090');
});

test('systems and engine versions', () => {
  assert.deepEqual(systemName('Linux-6.12.1-generic (Debian GNU/Linux 13)'), { os: 'Debian 13', osDetail: 'kernel 6.12.1-generic' });
  assert.deepEqual(systemName('Windows 11 Pro 6.3 (Build 26300)'), { os: 'Windows 11 Pro', osDetail: 'build 26300' });
  assert.deepEqual(systemName('Something else'), { os: 'Something else', osDetail: null });
  assert.equal(engineVersion('llamacpp', 'b12973'), 'b12973');
  assert.equal(engineVersion('flm', 'v1.0.15'), '1.0.15');
  assert.equal(engineVersion('moonshine', 'moonshine0.0.62'), '0.0.62');
  assert.equal(engineVersion('flm', ''), null);
});

const recipes = {
  llamacpp: { backends: { vulkan: { state: 'installed', version: 'b2' }, rocm: { state: 'installed', version: 'b1' }, cpu: { state: 'installable', version: 'b2' } } },
  flm: { backends: { npu: { state: 'update_required', version: 'v1.0.11' } } },
};

test('finds the engine a model runs on', () => {
  const engines = readEngines(recipes);
  assert.deepEqual(engines.map((e) => [e.name, e.on, e.version, e.updateNeeded]), [['llama.cpp', 'Vulkan', 'b2', false], ['llama.cpp', 'ROCm', 'b1', false], ['FastFlowLM', 'NPU', '1.0.11', true]]);
  const on = (recipe: string, program: string, option?: string): string | undefined => engineOf(engines, recipe, [program], option)?.on;
  assert.equal(on('llamacpp', '/srv/bin/llamacpp/rocm-stable/llama-b1/llama-server', 'vulkan'), 'ROCm', 'the program that runs wins over the option');
  assert.equal(on('llamacpp', 'C:\\srv\\bin\\llamacpp\\vulkan\\llama-server.exe'), 'Vulkan');
  assert.equal(on('llamacpp', '/usr/bin/llama-server', 'rocm'), 'ROCm');
  assert.equal(on('llamacpp', '/usr/bin/llama-server', 'auto'), undefined, 'two candidates and no sign: not known');
  assert.equal(on('flm', '/usr/bin/flm'), 'NPU', 'the only one installed');
});

test('a server that says little leaves blanks, not zeros', () => {
  const s = readSpecs({ devices: { nvidia_gpu: [{ available: false, name: 'Absent GPU' }] } });
  assert.deepEqual(s, { cpu: null, cores: null, threads: null, gpus: [], sharedMemory: false, npuFamily: null, os: null, osDetail: null, diskFree: null, diskTotal: null, engines: [] });
  assert.deepEqual(readSpecs(null), s);
});
