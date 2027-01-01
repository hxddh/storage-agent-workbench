import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import { QuitDialog } from './components/QuitDialog'
import { startDesktop } from './desktop'
import './index.css'

startDesktop()
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
    <QuitDialog />
  </StrictMode>,
)
