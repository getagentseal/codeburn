import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'

import { App } from '../App'
import { clearHeadlinesOnUpgrade } from '../lib/overviewSnapshot'
import { installPageHiddenClass } from '../lib/pageVisibility'
import { setDesign } from '../next/design'
import { version } from '../../package.json'
import '../styles/indigo.css'
import '../styles/plain.css'
import '../next/system.css'
import '../next/frame.css'
import './web.css'

clearHeadlinesOnUpgrade(version)
installPageHiddenClass()
setDesign('next')
document.documentElement.dataset.host = 'web'

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
  </StrictMode>,
)
