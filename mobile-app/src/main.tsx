import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import App from './App';
import './index.css';

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
);

// Service worker: opens the app with no signal and shows notifications.
// Browsers only offer it on HTTPS (or localhost); over plain LAN HTTP the app
// still works online and keeps alerts offline in IndexedDB.
if ('serviceWorker' in navigator) {
  navigator.serviceWorker.register('/mobile-app/sw.js', { scope: '/mobile-app/' })
    .catch((err) => console.warn('[Field] Service worker not registered:', err));
}
