import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { App } from './App'
import { AuthorizePage } from './pages/authorize'
import './styles.css'

const root = document.getElementById('root')
if (!root) throw new Error('missing #root')

// /sites/authorize is the approval page of a client's browser login; everything else is the list
const page = location.pathname === '/sites/authorize' ? <AuthorizePage /> : <App />

createRoot(root).render(<StrictMode>{page}</StrictMode>)
