import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import * as Sentry from '@sentry/react'
import './index.css'
import App from './ProductivityPlus.jsx'
import { ToastProvider } from './ui/Toast.jsx'
import { ConfirmProvider } from './ui/ConfirmDialog.jsx'
import {
  sanearEventoSentry,
  sanearMigaSentry,
} from './lib/sentry-privacidad.js'

const sentryDsn = import.meta.env.VITE_SENTRY_DSN

if (sentryDsn) {
  Sentry.init({
    dsn: sentryDsn,
    environment: import.meta.env.MODE,
    sendDefaultPii: false,
    tracesSampleRate: 0,
    integrations: (integracionesPredeterminadas) =>
      integracionesPredeterminadas.filter(
        ({ name }) => name !== 'BrowserTracing' && name !== 'Replay',
      ),
    ignoreErrors: [
      /ResizeObserver loop/i,
      /^AbortError$/i,
      /Extension context invalidated/i,
      /(?:chrome|moz)-extension:\/\//i,
    ],
    beforeSend: sanearEventoSentry,
    beforeBreadcrumb: sanearMigaSentry,
  })
}

const app = (
  <ToastProvider>
    <ConfirmProvider>
      <App />
    </ConfirmProvider>
  </ToastProvider>
)

createRoot(document.getElementById('root')).render(
  <StrictMode>
    {import.meta.env.DEV ? (
      app
    ) : (
      <Sentry.ErrorBoundary fallback={<p>Ocurrió un error inesperado.</p>}>
        {app}
      </Sentry.ErrorBoundary>
    )}
  </StrictMode>,
)
