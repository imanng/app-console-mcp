#!/usr/bin/env node
import { serveStdio } from '@modelcontextprotocol/server/stdio';
import { createServer } from './server.ts';

// Stdout carries the protocol, so problems go to stderr.
serveStdio(() => createServer(), { onerror: error => console.error(`googleplayconsole-mcp: ${error.message}`) });
