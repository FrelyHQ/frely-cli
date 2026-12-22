import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, readFile, stat, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { configFieldsOf, planConfigSetup, secretDropSuggestions, skillConfigDir, writeConfigValues } from "./config-wizard.js";

const manifest = {
  config: { fields: [
    { name: "owner_name", sensitivity: "private", required: true, suggestedScope: "global", description: "Copyright owner name" },
    { name: "id_number", sensitivity: "secret", required: true, suggestedScope: "global", description: "Owner ID number" },
    { name: "software_name", sensitivity: "public", required: false, suggestedScope: "project", description: "Software title" },
  ] },
};

async function roots() {
  const home = await mkdtemp(join(tmpdir(), "frely-wizard-home-"));
  const projectDir = await mkdtemp(join(tmpdir(), "frely-wizard-project-"));
  return { home, projectDir };
}

test("reads only well-formed declared fields", () => {
    assert.deepEqual(configFieldsOf(manifest).map(field => field.name), ["owner_name", "id_number", "software_name"]);
    assert.deepEqual(configFieldsOf(null), []);
    assert.deepEqual(configFieldsOf({ config: { fields: [{ name: "1bad", sensitivity: "secret" }, { name: "ok", sensitivity: "weird" }] } }), []);
});

test("asks only for fields no layer holds yet", async () => {
    const { home, projectDir } = await roots();
    const globalDir = skillConfigDir("global", "ccopyright", home, projectDir);
    await mkdir(globalDir, { recursive: true });
    await writeFile(join(globalDir, "data.local.yaml"), "owner_name: \"Ada\"\n");
    await writeFile(join(globalDir, "secrets.local.yaml"), "id_number: \"fake-123\"\n", { mode: 0o600 });
    const plan = await planConfigSetup({ skill: "ccopyright", manifest, home, projectDir });
    assert.deepEqual(plan.missing.map(field => field.name), ["software_name"]);
    assert.deepEqual(plan.fields.find(field => field.name === "owner_name")?.presentIn, ["global"]);
    assert.ok(!JSON.stringify(plan).includes("fake-123"));
});

test("writes each sensitivity to its file, merging and keeping other keys", async () => {
    const { home, projectDir } = await roots();
    const fields = configFieldsOf(manifest);
    const globalDir = skillConfigDir("global", "ccopyright", home, projectDir);
    await mkdir(globalDir, { recursive: true });
    await writeFile(join(globalDir, "secrets.local.yaml"), "other_key: \"keep-me\"\n", { mode: 0o600 });
    await writeConfigValues({ skill: "ccopyright", scope: "global", home, projectDir, values: [
      { field: fields[0]!, value: "Ada Lovelace" },
      { field: fields[1]!, value: "fake-123" },
      { field: fields[2]!, value: "" },
    ] });
    assert.ok((await readFile(join(globalDir, "data.local.yaml"), "utf8")).includes('owner_name: "Ada Lovelace"'));
    const secrets = await readFile(join(globalDir, "secrets.local.yaml"), "utf8");
    assert.ok(secrets.includes('other_key: "keep-me"'));
    assert.ok(secrets.includes('id_number: "fake-123"'));
    if (process.platform !== "win32") assert.equal((await stat(join(globalDir, "secrets.local.yaml"))).mode & 0o777, 0o600);
    const plan = await planConfigSetup({ skill: "ccopyright", manifest, home, projectDir });
    assert.deepEqual(plan.missing.map(field => field.name), ["software_name"]);
});

test("public fields go under data: in config.yaml", async () => {
    const { home, projectDir } = await roots();
    const fields = configFieldsOf(manifest);
    await writeConfigValues({ skill: "ccopyright", scope: "project", home, projectDir, values: [{ field: fields[2]!, value: "Demo App" }] });
    const config = await readFile(join(skillConfigDir("project", "ccopyright", home, projectDir), "config.yaml"), "utf8");
    assert.equal(config, 'data:\n  software_name: "Demo App"\n');
    const plan = await planConfigSetup({ skill: "ccopyright", manifest, home, projectDir });
    assert.deepEqual(plan.fields.find(field => field.name === "software_name")?.presentIn, ["project"]);
});

test("suggests secret_drop yaml targets for the missing private and secret fields only", async () => {
    const { home, projectDir } = await roots();
    const plan = await planConfigSetup({ skill: "ccopyright", manifest, home, projectDir });
    const drops = secretDropSuggestions(plan, "global", home, projectDir);
    assert.deepEqual(drops.map(drop => drop.target.path.endsWith("secrets.local.yaml") ? "secret" : "private"), ["secret", "private"]);
    assert.equal(drops[0]!.target.kind, "file"); assert.equal(drops[0]!.target.format, "yaml"); assert.equal(drops[0]!.target.mode, "0600");
    assert.deepEqual(drops[0]!.target.fields, [{ name: "id_number", label: "Owner ID number", type: "password", required: true }]);
    assert.ok(!JSON.stringify(drops).includes("software_name"));
});
