#!/usr/bin/env bun
import { main } from "./src/app/cli.ts";

await main(process.argv.slice(2));
