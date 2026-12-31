import { test } from 'node:test';
import assert from 'node:assert/strict';
import { workloadLabels, runtimeWorkloads } from '../src/hardware.ts';
import { backendCatalog } from '../src/specs.ts';

const { items } = backendCatalog({recipes: { llamacpp: { backends: {
  cpu:{state:'installed'}, gpu:{state:'installable'}, old:{state:'unsupported'},
}}}});
const chat = { name:'a', recipe:'llamacpp', workloads:['chat'], loadable:true };

test('workload evidence is explicit, bounded and independent of the display type fallback', () => {
  assert.deepEqual(workloadLabels(['chat','vision','embeddings','embedding','other',null]), ['chat','vision','embedding']);
  assert.deepEqual(workloadLabels(['invalid','audio',42,{}]), []);
  assert.deepEqual(workloadLabels(['tts','image','transcription','reranking','classification']),
    ['tts','image','transcription','reranking','classification']);
});

test('workload filters respect explicit runtimes and reject missing, stale and ambiguous evidence', () => {
  const match = (key:string) => runtimeWorkloads(items, [
    chat, {...chat, name:'b', requiredBackend:'cpu', workloads:['embedding']},
    {...chat, name:'c', requiredBackend:null, workloads:['tts']},
    {...chat, name:'d', loadable:false, workloads:['image']},
    {...chat, name:'e', workloads:['vision']}, {...chat, name:'e', workloads:['vision']},
  ]).find(b=>b.backend===key)?.workloads;
  assert.deepEqual(match('cpu'), ['chat','embedding']);
  assert.deepEqual(match('gpu'), ['chat']);
  assert.deepEqual(match('old'), []);
  assert.deepEqual(runtimeWorkloads(items,null)[0]!.workloads, []);
  assert.deepEqual(runtimeWorkloads([...items,items[0]!],[chat])[0]!.workloads, []);
});
