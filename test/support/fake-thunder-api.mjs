import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));

function loadFixture(name, fallback) {
  try {
    return JSON.parse(readFileSync(join(here, 'thunder-fixtures', name), 'utf8'));
  } catch {
    return fallback;
  }
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function scrub(value) {
  if (Array.isArray(value)) {
    return value.map(scrub);
  }
  if (value && typeof value === 'object') {
    const output = {};
    for (const [key, item] of Object.entries(value)) {
      output[key] = /token|key|secret|password|conf/i.test(key)
        ? '[REDACTED]'
        : scrub(item);
    }
    return output;
  }
  return value;
}

function sendJson(response, status, value) {
  response.statusCode = status;
  response.setHeader('content-type', 'application/json');
  response.end(JSON.stringify(value));
}

export function createFakeThunderApi({ token = 'test-token', state = {}, port = 0 } = {}) {
  const calls = [];
  const instances = new Map(Object.entries(state.instances ?? {}));
  const snapshots = [...(state.snapshots ?? [])];
  const settings = {
    tier: state.tier ?? 'verified',
    quotas: state.quotas ?? {
      instances: { limit: 16, usage: 0 },
      standard_gpus: { limit: 64, usage: 0 },
      premium_gpus: { limit: 64, usage: 0 },
    },
  };
  let nextId = 0;
  let quotaError = null;
  let serviceError = false;
  // Machines that are made and whose answer is lost; a list that cannot be read; machines a list leaves out.
  let lost = 0;
  let garbage = false;
  let hidden = [];

  const server = createServer(async (request, response) => {
    const chunks = [];
    for await (const chunk of request) {
      chunks.push(chunk);
    }
    const raw = Buffer.concat(chunks).toString('utf8');
    let body;
    if (raw) {
      try {
        body = JSON.parse(raw);
      } catch {
        body = raw;
      }
    }

    const url = new URL(request.url, `http://${request.headers.host}`);
    const path = url.pathname;
    calls.push({
      method: request.method,
      path: `${path}${url.search}`,
      body: scrub(body),
    });

    if (serviceError) {
      sendJson(response, 503, {
        code: 503,
        error: 'service_unavailable',
        message: 'temporary unavailable',
      });
      return;
    }

    const publicPath = path.startsWith('/v2/') || path.endsWith('/thunder-templates');
    if (!publicPath && request.headers.authorization !== `Bearer ${token}`) {
      sendJson(response, 401, {
        code: 401,
        error: 'unauthorized',
        message: 'invalid token',
      });
      return;
    }

    if (path === '/v2/pricing') {
      sendJson(response, 200, loadFixture('v2_pricing.json', {
        h100_x1: 3.2,
        additional_vcpus: 0.04,
        disk_gb: 0.0003,
        snapshot_gb: 0.0001,
      }));
      return;
    }
    if (path === '/v2/specs') {
      sendJson(response, 200, loadFixture('v2_specs.json', {}));
      return;
    }
    if (path === '/v2/status') {
      sendJson(response, 200, loadFixture('v2_status.json', {}));
      return;
    }
    if (path === '/v1/thunder-templates') {
      sendJson(response, 200, loadFixture('v1_thunder-templates.json', []));
      return;
    }
    if (path === '/v1/instances/list' && request.method === 'GET') {
      if (garbage) response.end('<html>bad gateway</html>');
      else sendJson(response, 200, Object.fromEntries([...instances].filter(([, item]) => !hidden.includes(item.uuid))));
      return;
    }
    if (path === '/v1/quotas' && request.method === 'GET') {
      sendJson(response, 200, clone(settings));
      return;
    }
    if (path === '/v1/instances/create' && request.method === 'POST') {
      if (quotaError) {
        const error = quotaError;
        quotaError = null;
        sendJson(response, 409, error);
        return;
      }
      const id = String(nextId++);
      const uuid = `uuid-${id}`;
      const item = {
        cpuCores: String(body?.cpu_cores ?? 4),
        numGpus: String(body?.num_gpus ?? 1),
        gpuType: body?.gpu_type ?? 'h100',
        status: 'RUNNING',
        uuid,
        name: body?.name ?? '',
        ip: '127.0.0.1',
        port: 2200 + Number(id),
        storage: body?.disk_size_gb ?? 100,
        template: body?.template ?? 'base',
        createdAt: new Date().toISOString(),
        httpPorts: [],
        workspace_id: 'fake',
      };
      instances.set(id, item);
      if (lost > 0) {
        lost -= 1;
        request.socket.destroy();
        return;
      }
      sendJson(response, 201, { identifier: Number(id), key: 'PRIVATE-KEY-FAKE', uuid });
      return;
    }

    const instanceMatch = path.match(/^\/v1\/instances\/([^/]+)\/(delete|modify|ports|add_key)$/);
    if (instanceMatch) {
      const [, key, action] = instanceMatch;
      const item = instances.get(key) ?? [...instances.values()].find((value) => value.uuid === key);
      if (!item) {
        sendJson(response, 404, {
          code: 404,
          error: 'not_found',
          message: 'instance not found',
        });
        return;
      }
      if (action === 'delete') {
        for (const [id, value] of instances) {
          if (value === item) {
            instances.delete(id);
          }
        }
        sendJson(response, 200, { message: 'deleted' });
        return;
      }
      if (action === 'ports') {
        item.httpPorts = [
          ...(item.httpPorts ?? []),
          ...(body?.add_ports ?? []),
        ].filter((port) => !(body?.remove_ports ?? []).includes(port));
        sendJson(response, 200, { http_ports: item.httpPorts });
        return;
      }
      sendJson(response, 200, item);
      return;
    }

    if (path === '/v1/snapshots/list') {
      sendJson(response, 200, clone(snapshots));
      return;
    }
    if (path === '/v1/snapshots/create' && request.method === 'POST') {
      const snapshot = {
        id: `snap-${snapshots.length}`,
        name: body?.name,
        status: 'READY',
        createdAt: Date.now(),
        minimumDiskSizeGb: 100,
      };
      snapshots.push(snapshot);
      sendJson(response, 202, snapshot);
      return;
    }
    const snapshotDelete = path.match(/^\/v1\/snapshots\/([^/]+)$/);
    if (snapshotDelete && request.method === 'DELETE') {
      const index = snapshots.findIndex((item) => item.id === snapshotDelete[1]);
      if (index >= 0) {
        snapshots.splice(index, 1);
      }
      sendJson(response, 200, { message: 'deleted' });
      return;
    }

    if (path === '/v1/invoices/upcoming' && request.method === 'GET') {
      if (state.balanceCents === undefined) return sendJson(response, 403, { error: 'forbidden' });
      return sendJson(response, 200, { card_on_file: false, current_credit: 80, net_account_position_cents: state.balanceCents });
    }

    if (path === '/v1/credit-alert') {
      if (request.method === 'GET') {
        sendJson(response, 200, { alert: state.alert ?? null });
        return;
      }
      if (request.method === 'PUT') {
        state.alert = { amount_cents: body?.amount_cents, armed: true };
        sendJson(response, 200, { alert: state.alert });
        return;
      }
      if (request.method === 'DELETE') {
        state.alert = null;
        sendJson(response, 200, { alert: null });
        return;
      }
    }
    if (path === '/v1/sandboxes' && request.method === 'GET') {
      sendJson(response, 200, { sandboxes: clone(state.sandboxes ?? []) });
      return;
    }
    const stop = path.match(/^\/v1\/sandboxes\/([^/]+)\/stop$/);
    if (stop) {
      sendJson(response, 202, { id: stop[1], status: 'STOPPING' });
      return;
    }
    sendJson(response, 404, {
      code: 404,
      error: 'not_found',
      message: `unknown endpoint ${path}`,
    });
  });

  return {
    server,
    calls,
    setQuotaError(error = {
      code: 409,
      error: 'quota_exceeded',
      message: 'quota exceeded',
      quota: { key: 'instances', limit: 1, requested: 1, usage: 1 },
    }) {
      quotaError = error;
    },
    instances,
    state,
    loseAnswers(count = 1) { lost = count; },
    setGarbage(value = true) { garbage = value; },
    hide(uuids) { hidden = uuids; },
    setUnavailable(value = true) {
      serviceError = value;
    },
    async listen() {
      await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
      return `http://127.0.0.1:${server.address().port}`;
    },
    async close() {
      await new Promise((resolve) => server.close(resolve));
    },
  };
}

export async function startFakeThunderApi(options = {}) {
  const fake = createFakeThunderApi(options);
  const url = await fake.listen();
  return { ...fake, url };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const fake = await startFakeThunderApi({
    token: process.env.FAKE_THUNDER_TOKEN ?? 'test-token',
    port: Number(process.env.FAKE_THUNDER_PORT ?? 0),
  });
  process.stdout.write(`${fake.url}\n`);
}
