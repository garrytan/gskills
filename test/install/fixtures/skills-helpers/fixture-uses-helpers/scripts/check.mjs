import { checkEnv } from "../../../lib/env.mjs";
import { loadRoster, modelFor } from "../../../lib/models.mjs";

const roster = loadRoster({ env: {} });
console.log(JSON.stringify({ env: checkEnv([]).ok, about: roster.about, writer: modelFor("writer", roster).id }));
