import { test } from 'node:test';
import assert from 'node:assert/strict';
import { amdGpuFromSysfs, parseDrmFdinfo, amdNamesFromSmi, runtimeSummary, buildAlerts } from '../src/services/llamaDashboard.js';

// Values read on 2026-12-06 from an RX 9060 XT (gfx1200, amdgpu driver in Linux 7.2.15, ROCm 7.2.4)
// with llama-server (HIP build) running Qwen4-35B-A3B.

const SYSFS = {
  index: 0,
  pdev: '0000:08:00.0',
  vramUsed: '13825683456\n',
  vramTotal: '17095983104\n',
  busy: '29\n',
  hwmon: {
    temp1_input: '52000\n', temp1_label: 'edge\n',
    temp2_input: '53000\n', temp2_label: 'junction\n',
    temp3_input: '50000\n', temp3_label: 'mem\n',
    power1_average: '20000000\n',
  },
  name: 'AMD Radeon RX 9060 XT',
  driver: 'amdgpu · Linux 7.2.15-76070215-generic · ROCm 7.2.4',
};

test('amdgpu sysfs files → the nvidia-smi shape, edge temperature as tempC', () => {
  assert.deepEqual(amdGpuFromSysfs(SYSFS), {
    index: 0, name: 'AMD Radeon RX 9060 XT', memUsedMiB: 13185, memTotalMiB: 16304, utilPct: 29,
    tempC: 52, junctionC: 53, powerW: 20, driver: SYSFS.driver, pdev: '0000:08:00.0',
  });
});

test('missing pieces: no labels, power1_input, no name, no VRAM total', () => {
  const g = amdGpuFromSysfs({ vramUsed: '0', vramTotal: '1073741824', hwmon: { temp1_input: '41000', power1_input: '7500000' } });
  assert.equal(g.tempC, 41);
  assert.equal(g.junctionC, null);
  assert.equal(g.powerW, 8);
  assert.equal(g.name, 'AMD GPU');
  assert.equal(g.utilPct, null);
  assert.equal(amdGpuFromSysfs({ vramTotal: null }), null);
});

const FDINFO_NEW = `pos:\t0
flags:\t02100002
drm-driver:\tamdgpu
drm-client-id:\t98
drm-pdev:\t0000:08:00.0
pasid:\t97
drm-total-cpu:\t326356 KiB
drm-resident-gtt:\t8260 KiB
drm-total-vram:\t12598228 KiB
drm-shared-vram:\t0
drm-resident-vram:\t12598228 KiB
`;
const FDINFO_LEGACY = `drm-driver:\tamdgpu
drm-client-id:\t12
drm-pdev:\t0000:03:00.0
drm-memory-vram:\t2048 MiB
`;

test('fdinfo: VRAM per GPU, current and legacy keys, one count per DRM client', () => {
  assert.deepEqual(parseDrmFdinfo([FDINFO_NEW]), { '0000:08:00.0': 12303 });
  assert.deepEqual(parseDrmFdinfo([FDINFO_NEW, FDINFO_NEW, FDINFO_LEGACY, 'pos:\t0\nflags:\t0\n', null]),
    { '0000:08:00.0': 12303, '0000:03:00.0': 2048 });
});

test('amd-smi names by PCI address; anything else gives none', () => {
  const json = JSON.stringify({ gpu_data: [{ gpu: 0, asic: { market_name: 'AMD Radeon RX 9060 XT', device_id: '0x7590' }, bus: { bdf: '0000:08:00.0' } }] });
  assert.deepEqual(amdNamesFromSmi(json), { '0000:08:00.0': 'AMD Radeon RX 9060 XT' });
  assert.deepEqual(amdNamesFromSmi('amd-smi: command not found'), {});
});

test('llm_status and alerts take an AMD reading like an NVIDIA one', () => {
  const gpu = { vendor: 'amd', gpus: [{ ...amdGpuFromSysfs(SYSFS), llamaMiB: 12303 }], llamaMiB: 12303 };
  const out = runtimeSummary({ backend: 'llama', server: { reachable: false }, gpu });
  assert.equal(out.gpu[0].vendor, 'amd');
  assert.equal(out.gpu[0].junctionC, 53);
  assert.equal(out.llamaServerVramMiB, 12303);
  // The alert reads the edge sensor: a 95 °C junction alone is normal load, not a warning.
  const hot = { ...gpu, gpus: [{ ...gpu.gpus[0], tempC: 70, junctionC: 95 }] };
  assert.deepEqual(buildAlerts({ server: { reachable: true }, gpu: hot, xid: null, updates: null }), []);
});
