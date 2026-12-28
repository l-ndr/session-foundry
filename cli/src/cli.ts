#!/usr/bin/env node
import module from 'node:module';

/**
 * sf's entry. Agents run sf often, so start-up time counts: Node 22.1 and
 * later keep the compiled code on disk between runs (in the system's temp
 * folder), which saves a few milliseconds each time. It has to be on before
 * the rest is loaded, hence this file; the commands are in commands.ts and cli/, their reference in help.ts.
 */
(module as { enableCompileCache?: () => unknown }).enableCompileCache?.();
await import('./commands.js');
