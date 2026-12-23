import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { startAnalytics } from './analytics.ts';
import { readBoot } from './boot.ts';
import { Admin } from './pages/Admin.tsx';
import { Domains } from './pages/Domains.tsx';
import { NewScan } from './pages/NewScan.tsx';
import { Overview } from './pages/Overview.tsx';
import { ScanDetail } from './pages/ScanDetail.tsx';
import { Scans } from './pages/Scans.tsx';
import { Feedback } from './pages/Feedback.tsx';
import { Launching } from './pages/Launching.tsx';
import { Login } from './pages/Login.tsx';
import { Forgot, Notice, Reset, Waitlist } from './pages/Recovery.tsx';
import { SandboxGrid } from './pages/SandboxGrid.tsx';
import { Shell } from './pages/Shell.tsx';
import './styles/base.css';
import './styles/design-platform.css';
import './styles/framewrite.css';
import './styles/global.css';

// Same palette switch as the harness boot script: system preference toggles body[data-ds-dark-theme].
const dark = matchMedia('(prefers-color-scheme: dark)');
const applyTheme = () => document.body.toggleAttribute('data-ds-dark-theme', dark.matches);
applyTheme();
dark.addEventListener('change', applyTheme);

const boot = readBoot();

// Standalone gateway pages jump out if they ever render inside the app iframe (e.g. session expired).
// The launching page lives in that iframe on purpose, so it never busts.
// Feedback also stays put: the shell shows it in a dialog.
if (boot.page !== 'launching' && boot.page !== 'shell' && boot.page !== 'feedback' && top !== self && top) top.location.href = location.href;

if (boot.ga && top === self) startAnalytics(boot.ga, boot.page);

function App() {
  switch (boot.page) {
    case 'login': return <Login {...boot} />;
    case 'forgot': return <Forgot {...boot} />;
    case 'reset': return <Reset {...boot} />;
    case 'waitlist': return <Waitlist {...boot} />;
    case 'notice': return <Notice {...boot} />;
    case 'feedback': return <Feedback {...boot} />;
    case 'launching': return <Launching {...boot} />;
    case 'shell': return <Shell {...boot} />;
    case 'sandboxes': return <SandboxGrid {...boot} />;
    case 'domains': return <Domains {...boot} />;
    case 'scans': return <Scans {...boot} />;
    case 'overview': return <Overview {...boot} />;
    case 'scan-new': return <NewScan {...boot} />;
    case 'scan': return <ScanDetail {...boot} />;
    case 'admin': return <Admin {...boot} />;
  }
}

createRoot(document.getElementById('root')!).render(<StrictMode><App /></StrictMode>);
