const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const root = path.resolve(__dirname, "..");
const config = path.join(root, ".wrangler/deploy/wrangler.toml");
const name = "telegram-private-chatbot";

function wrangler(args, inherit = false) {
    return execFileSync("npx", ["wrangler", ...args], {
        cwd: root, encoding: "utf8", stdio: inherit ? "inherit" : ["ignore", "pipe", "inherit"]
    });
}

const sourceConfig = fs.readFileSync(path.join(root, "wrangler.toml"), "utf8");
const configuredId = sourceConfig.match(/^database_id\s*=\s*"([^"]+)"/m)?.[1];
let databaseId = configuredId;
if (!databaseId) {
    let databases = JSON.parse(wrangler(["d1", "list", "--json"]));
    let database = databases.find(database => database.name === name);
    if (!database) {
        wrangler(["d1", "create", name, "--update-config=false"], true);
        databases = JSON.parse(wrangler(["d1", "list", "--json"]));
        database = databases.find(database => database.name === name);
    }
    databaseId = database?.uuid;
}
if (!databaseId) throw new Error("D1 database could not be resolved");

let source = sourceConfig
    .replace(/^main\s*=.*$/m, 'main = "../build/worker.js"')
    .replace(/^migrations_dir\s*=.*$/m, 'migrations_dir = "../../migrations"');
if (!configuredId) source = source.replace(/^(binding = "DB")$/m, `$1\ndatabase_id = "${databaseId}"`);
fs.mkdirSync(path.dirname(config), { recursive: true });
fs.writeFileSync(config, source);
wrangler(["d1", "migrations", "apply", "DB", "--remote", "--config", config], true);
