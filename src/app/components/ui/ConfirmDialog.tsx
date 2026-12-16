import { useEffect, useId, useRef, type ReactNode } from 'react'

interface ConfirmDialogProps {
  open: boolean
  title: ReactNode
  children?: ReactNode
  confirmLabel: string
  /** Defaults to Cancel. Escape and a click outside also choose this. */
  cancelLabel?: string
  /** For actions that destroy something: the confirm button turns red. */
  danger?: boolean
  onConfirm: () => void
  onCancel: () => void
}

/** A modal on the native `<dialog>`, which brings focus trapping and Escape with it. */
export function ConfirmDialog({ open, title, children, confirmLabel, cancelLabel = 'Cancel', danger = false, onConfirm, onCancel }: ConfirmDialogProps) {
  const ref = useRef<HTMLDialogElement>(null)
  const titleId = useId()

  useEffect(() => {
    const dialog = ref.current
    if (!dialog) return
    if (open && !dialog.open) dialog.showModal()
    else if (!open && dialog.open) dialog.close()
  }, [open])

  return (
    <dialog
      ref={ref}
      className="modal"
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault()
        onCancel()
      }}
      // The dialog has no padding, so a click whose target is the dialog itself landed on the backdrop.
      onClick={(event) => event.target === ref.current && onCancel()}
    >
      <div className="modal-body">
        <h2 id={titleId} className="modal-title">{title}</h2>
        {children}
      </div>
      <div className="modal-footer">
        <button type="button" className="btn" onClick={onCancel}>{cancelLabel}</button>
        <button type="button" className={`btn ${danger ? 'btn--danger-solid' : 'btn--primary'}`} onClick={onConfirm}>{confirmLabel}</button>
      </div>
    </dialog>
  )
}
