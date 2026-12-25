import { MCP_TOOL_NAMES } from '@twiggy/shared';

// Phase 1 shell only. The Genie chat experience is implemented in Phase 8.
export default function HomePage() {
  return (
    <main style={{ maxWidth: 640, margin: '0 auto', padding: '48px 16px' }}>
      <h1>Twiggy Genie</h1>
      <p>The Genie ordering assistant is under construction.</p>
      <p>
        Planned MCP tools: <code>{MCP_TOOL_NAMES.join(', ')}</code>
      </p>
    </main>
  );
}
