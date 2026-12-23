import { createPortal } from 'react-dom'

import type { Toast } from '../../lib/toast'
import { Icon } from '../icons'
import './notices.css'

/** What came of something that was just pressed. It stands there empty as well,
 *  because a screen reader only hears what changes in a place it knows. */
export function ToastLine({ toast, leaving }: { toast: Toast | null; leaving: boolean }) {
  return createPortal(
    <div className="cb cb-notice-toast" role="status">
      {toast && <p key={toast.id} className={leaving ? 'cb-toast leaving' : 'cb-toast'}>{toast.kind === 'error' && <Icon name="warning" />}{toast.text}</p>}
    </div>,
    document.body,
  )
}
