import React, { useState } from 'react';
import { createRoot } from 'react-dom/client';
import '../src/index.css';
import { AgentProfilesModal } from '../src/components/AgentProfilesModal';

const INITIAL_PROFILES = [
  { id: 'gongshu', name: '公输', runtimeKind: 'codex', revision: 1 },
  { id: 'mingjian', name: '明鉴', runtimeKind: 'acp', revision: 1 },
];

const AGENT_AVAILABILITY = [
  { runtimeKind: 'codex', status: 'available', detail: 'synthetic ready' },
  { runtimeKind: 'acp', status: 'available', detail: 'synthetic ready' },
  { runtimeKind: 'pi-rpc', status: 'available', detail: 'synthetic ready' },
];

function FixtureApp() {
  const [profiles, setProfiles] = useState(INITIAL_PROFILES);

  return React.createElement(AgentProfilesModal, {
    profiles,
    loading: false,
    loadError: null,
    agentAvailability: AGENT_AVAILABILITY,
    onReload: async () => profiles,
    onCreateProfile: async ({ name, runtimeKind }) => {
      const created = { id: `profile-${profiles.length + 1}`, name, runtimeKind, revision: 1 };
      setProfiles((prev) => [...prev, created]);
      return created;
    },
    onUpdateProfile: async ({ id, name, runtimeKind, expectedRevision }) => {
      const updated = { id, name, runtimeKind, revision: expectedRevision + 1 };
      setProfiles((prev) => prev.map((p) => (p.id === id ? updated : p)));
      return updated;
    },
    onClose: () => {},
  });
}

createRoot(document.getElementById('root')).render(React.createElement(FixtureApp));
