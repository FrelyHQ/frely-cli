import assert from "node:assert/strict";
import { mkdtemp, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createMcpServer } from "./mcp.js";
import { createDeviceAdminHub, DEVICE_ADMIN_META_KEY } from "../device/device-admin.js";
import { MaintenanceGate } from "../update/maintenance.js";

const text = (result: Awaited<ReturnType<Client["callTool"]>>) => (result.content as Array<{ text: string }>)[0]!.text;
const proof = (action: string) => ({ [DEVICE_ADMIN_META_KEY]: { approvalId: "appr_1", action } });

test("device_admin is never listed, refuses an agent call without the owner stamp, and does not hold the maintenance gate", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "frely-device-admin-")));
  const gate = new MaintenanceGate();
  let idleDuringUpgrade: boolean | undefined;
  const deviceAdmin = createDeviceAdminHub({
    version: "1.2.3",
    upgrade: async () => { idleDuringUpgrade = gate.idle; return { outcome: "current", target: "1.2.3" }; },
    doctor: async () => ({
      ok: true, version: "1.2.3", checkedAt: "2026-12-21T00:00:00.000Z",
      summary: { service: "Running", connection: "Connected (recent heartbeat)" },
      checks: [],
      update: { state: "current", currentVersion: "1.2.3", latestVersion: "1.2.3", message: "1.2.3 is up to date.", installation: { method: "standalone" } },
    }),
  });
  const server = await createMcpServer(root, { maintenance: gate, deviceAdmin });
  const client = new Client({ name: "frely-cli-device-admin-test", version: "1.0.0" }, { capabilities: {} });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  try {
    const listed = (await client.listTools()).tools.map((tool) => tool.name);
    assert.ok(!listed.includes("device_admin"), listed.join(","));

    const refused = await client.callTool({ name: "device_admin", arguments: { action: "upgrade" } });
    assert.equal(refused.isError, true);
    assert.match(text(refused), /owner channel/u);
    assert.equal(idleDuringUpgrade, undefined);

    const upgraded = JSON.parse(text(await client.callTool({ name: "device_admin", arguments: { action: "upgrade" }, _meta: proof("upgrade") })));
    assert.deepEqual([upgraded.ok, upgraded.state, upgraded.fromVersion, upgraded.toVersion, upgraded.daemonSwitched], [true, "current", "1.2.3", "1.2.3", false]);
    // The call itself is not counted, so the upgrader's idle check can pass.
    assert.equal(idleDuringUpgrade, true);

    const doctor = JSON.parse(text(await client.callTool({ name: "device_admin", arguments: { action: "doctor" }, _meta: proof("doctor") })));
    assert.deepEqual([doctor.ok, doctor.version, doctor.daemon, doctor.connection], [true, "1.2.3", "Running", "Connected (recent heartbeat)"]);
  } finally {
    await client.close();
    await server.close();
  }
});
