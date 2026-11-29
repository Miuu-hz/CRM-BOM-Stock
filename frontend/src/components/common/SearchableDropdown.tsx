import { useState, useRef, useEffect, useLayoutEffect } from 'react'
import { ChevronDown, Search, X } from 'lucide-react'
import { createPortal } from 'react-dom'

interface SearchableDropdownProps {
  id?: string
  'aria-label'?: string
  value: string
  onChange: (value: string) => void
  options: { id: string; label: string; searchText?: string }[]
  placeholder?: string
  disabled?: boolean
  className?: string
  clearable?: boolean
}

export function SearchableDropdown({
  id,
  'aria-label': ariaLabel,
  value,
  onChange,
  options,
  placeholder = 'เลือก...',
  disabled = false,
  className = '',
  clearable = true,
}: SearchableDropdownProps) {
  const [isOpen, setIsOpen] = useState(false)
  const [searchTerm, setSearchTerm] = useState('')
  const containerRef = useRef<HTMLDivElement>(null)
  const portalRef = useRef<HTMLDivElement>(null)
  const [dropdownPos, setDropdownPos] = useState<{ top?: number; bottom?: number; left: number; width: number; maxHeight: number }>({ top: 0, left: 0, width: 0, maxHeight: 320 })

  const selectedOption = options.find((opt) => opt.id === value)

  // Update dropdown position when opened
  useLayoutEffect(() => {
    if (isOpen && containerRef.current) {
      const updatePos = () => {
        const rect = containerRef.current!.getBoundingClientRect()
        const spaceBelow = window.innerHeight - rect.bottom
        if (spaceBelow < 330 && rect.top > spaceBelow) {
          setDropdownPos({
            bottom: window.innerHeight - rect.top + 4,
            left: rect.left,
            width: rect.width,
            maxHeight: Math.min(320, rect.top - 8),
          })
        } else {
          setDropdownPos({
            top: rect.bottom + 4,
            left: rect.left,
            width: rect.width,
            maxHeight: Math.min(320, window.innerHeight - rect.bottom - 8),
          })
        }
      }
      updatePos()
      window.addEventListener('resize', updatePos)
      window.addEventListener('scroll', updatePos, true)
      return () => {
        window.removeEventListener('resize', updatePos)
        window.removeEventListener('scroll', updatePos, true)
      }
    }
  }, [isOpen])

  // Filter options based on search term
  const filteredOptions = searchTerm
    ? options.filter(
        (opt) =>
          opt.label.toLowerCase().includes(searchTerm.toLowerCase()) ||
          opt.searchText?.toLowerCase().includes(searchTerm.toLowerCase())
      )
    : options

  // Handle click outside to close dropdown (using mousedown on document, but ignore inside portal)
  useEffect(() => {
    if (!isOpen) return
    const handleMouseDown = (event: MouseEvent) => {
      const target = event.target as Node
      if (containerRef.current && containerRef.current.contains(target)) return
      // If clicking inside portal dropdown, don't close
      if (portalRef.current && portalRef.current.contains(target)) return
      setIsOpen(false)
    }

    document.addEventListener('mousedown', handleMouseDown)
    return () => document.removeEventListener('mousedown', handleMouseDown)
  }, [isOpen])

  // Reset search when closed
  useEffect(() => {
    if (!isOpen) {
      setSearchTerm('')
    }
  }, [isOpen])

  const handleSelect = (id: string) => {
    onChange(id)
    setIsOpen(false)
    setSearchTerm('')
  }

  const handleClear = (e: React.MouseEvent) => {
    e.stopPropagation()
    onChange('')
  }

  const dropdownContent = (
    <div
      ref={portalRef}
      data-searchable-dropdown-portal
      className="fixed z-50 bg-[var(--surface)] border border-[var(--border)] rounded-lg shadow-xl flex flex-col"
      style={dropdownPos}
    >
      {/* Search Input */}
      <div className="p-2 border-b border-[var(--border)] shrink-0">
        <div className="relative">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-[var(--fg-3)]" />
          <input
            type="text"
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') {
                e.preventDefault()
                e.stopPropagation()
                if (filteredOptions.length >= 1) {
                  handleSelect(filteredOptions[0].id)
                }
              } else if (e.key === 'Escape') {
                e.preventDefault()
                e.stopPropagation()
                setIsOpen(false)
              }
            }}
            placeholder="ค้นหา..."
            className="w-full bg-[var(--bg)] border border-[var(--border)] rounded-lg pl-9 pr-3 py-2 text-sm text-[var(--fg-2)] focus:outline-none focus:border-phopy-indigo"
            autoFocus
          />
        </div>
      </div>

      {/* Options List */}
      <div role="listbox" className="flex-1 min-h-0 overflow-y-auto">
        {filteredOptions.length === 0 ? (
          <div className="p-3 text-center text-[var(--fg-4)] text-sm">
            ไม่พบข้อมูล
          </div>
        ) : (
          filteredOptions.map((option) => (
            <button
              key={option.id}
              type="button"
              role="option"
              aria-selected={value === option.id}
              onMouseDown={(e) => {
                e.preventDefault()
                handleSelect(option.id)
              }}
              className={`w-full px-3 py-2 text-left text-sm hover:bg-[var(--primary-soft)] transition-colors min-h-[44px] flex items-center ${
                value === option.id
                  ? 'bg-[var(--primary-soft)] text-[var(--primary)]'
                  : 'text-[var(--fg-2)]'
              }`}
            >
              {option.label}
            </button>
          ))
        )}
      </div>
    </div>
  )

  return (
    <div ref={containerRef} className={`relative ${className}`}>
      {/* Trigger Button */}
      <button
        type="button"
        id={id}
        aria-label={ariaLabel}
        aria-haspopup="listbox"
        aria-expanded={isOpen}
        onClick={() => !disabled && setIsOpen(!isOpen)}
        disabled={disabled}
        className={`phopy-input w-full h-[42px] py-0 flex items-center justify-between gap-2 text-left ${
          disabled ? 'opacity-50 cursor-not-allowed' : 'cursor-pointer'
        }`}
      >
        <span className={`truncate flex-1 min-w-0 text-sm ${selectedOption ? 'text-[var(--fg-2)]' : 'text-[var(--fg-4)]'}`}>
          {selectedOption?.label || placeholder}
        </span>
        <div className="flex items-center gap-1 shrink-0">
          {clearable && value !== '' && !disabled && (
            <div
              onClick={handleClear}
              className="p-1 hover:bg-[var(--surface-2)] rounded cursor-pointer flex items-center justify-center"
              role="button"
            >
              <X className="w-3.5 h-3.5 text-[var(--fg-3)] hover:text-[var(--fg-2)]" />
            </div>
          )}
          <ChevronDown
            className={`w-4 h-4 text-[var(--fg-3)] shrink-0 transition-transform ${isOpen ? 'rotate-180' : ''}`}
          />
        </div>
      </button>

      {/* Dropdown via Portal */}
      {isOpen && createPortal(dropdownContent, document.body)}
    </div>
  )
}
