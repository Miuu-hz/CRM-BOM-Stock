import { useState, useEffect } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import { useTranslation } from 'react-i18next'
import {
  Tag, Plus, Trash2, Edit2, Search, X, Save, Package, Info,
} from 'lucide-react'
import toast from 'react-hot-toast'
import materialsService, { MaterialCategory } from '../../services/materials'
import { UNIT_LABELS } from '../../hooks/useUnits'
import { SearchableDropdown } from '../../components/common/SearchableDropdown'

const ul = (u: string) => UNIT_LABELS[u] ? `${u} (${UNIT_LABELS[u]})` : u

const VALID_UNITS = Object.keys(UNIT_LABELS)

export default function MaterialCategories() {
  const { t } = useTranslation()
  const [categories, setCategories] = useState<MaterialCategory[]>([])
  const [loading, setLoading] = useState(true)
  const [showForm, setShowForm] = useState(false)
  const [editTarget, setEditTarget] = useState<MaterialCategory | null>(null)
  const [searchTerm, setSearchTerm] = useState('')

  // Form state
  const [code, setCode] = useState('')
  const [name, setName] = useState('')
  const [defaultUnit, setDefaultUnit] = useState('')
  const [description, setDescription] = useState('')
  const [itemType, setItemType] = useState<'raw' | 'wip' | 'finished' | 'service'>('raw')
  const [saving, setSaving] = useState(false)

  useEffect(() => { fetchAll() }, [])

  const fetchAll = async () => {
    setLoading(true)
    try {
      const data = await materialsService.getCategories()
      setCategories(data ?? [])
    } catch {
      toast.error(t('settings.materialCategories.toast.loadFailed'))
    } finally {
      setLoading(false)
    }
  }

  const openCreate = () => {
    setEditTarget(null)
    setCode('')
    setName('')
    setDefaultUnit('')
    setDescription('')
    setItemType('raw')
    setShowForm(true)
  }

  const openEdit = (c: MaterialCategory) => {
    setEditTarget(c)
    setCode(c.code)
    setName(c.name)
    setDefaultUnit(c.defaultUnit)
    setDescription(c.description || '')
    setItemType(c.itemType || 'raw')
    setShowForm(true)
  }

  const closeForm = () => { setShowForm(false); setEditTarget(null) }

  const handleSave = async () => {
    if (!code.trim() || !name.trim() || !defaultUnit) {
      return toast.error(t('settings.materialCategories.toast.validation'))
    }
    setSaving(true)
    try {
      if (editTarget) {
        await materialsService.updateCategory(editTarget.id, {
          name: name.trim(),
          defaultUnit,
          description: description.trim() || undefined,
          itemType,
        })
        toast.success(t('settings.materialCategories.toast.updateSuccess'))
      } else {
        await materialsService.createCategory({
          code: code.trim(),
          name: name.trim(),
          defaultUnit,
          description: description.trim() || undefined,
          itemType,
        })
        toast.success(t('settings.materialCategories.toast.createSuccess'))
      }
      closeForm()
      fetchAll()
    } catch (err: any) {
      toast.error(err?.response?.data?.message ?? t('settings.adminUserManagement.toast.error'))
    } finally {
      setSaving(false)
    }
  }

  const handleDelete = async (id: string, label: string) => {
    if (!confirm(t('settings.materialCategories.toast.deleteConfirm', { label }))) return
    try {
      await materialsService.deleteCategory(id)
      toast.success(t('settings.materialCategories.toast.deleteSuccess'))
      setCategories(prev => prev.filter(c => c.id !== id))
    } catch (err: any) {
      toast.error(err?.response?.data?.message ?? t('settings.materialCategories.toast.deleteFailed'))
    }
  }

  const filtered = !searchTerm
    ? categories
    : categories.filter(c =>
        c.name.toLowerCase().includes(searchTerm.toLowerCase()) ||
        c.code.toLowerCase().includes(searchTerm.toLowerCase()) ||
        c.defaultUnit.toLowerCase().includes(searchTerm.toLowerCase())
      )

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex items-center justify-between">
        <div className="flex items-center gap-3">
          <div className="p-2 bg-[var(--primary-soft)] rounded-lg">
            <Tag className="w-5 h-5 text-[var(--primary)]" />
          </div>
          <div>
            <h2 className="text-lg font-semibold text-[var(--fg-1)]">{t('settings.materialCategories.title')}</h2>
            <p className="text-xs text-[var(--fg-3)]">{t('settings.materialCategories.subtitle')}</p>
          </div>
        </div>
        <button
          onClick={openCreate}
          className="phopy-btn-primary flex items-center gap-2"
        >
          <Plus className="w-4 h-4" />
          {t('settings.materialCategories.add')}
        </button>
      </div>

      {/* Info */}
      <div className="flex items-start gap-2 p-3 bg-phopy-indigo/5 border border-phopy-indigo-50 rounded-lg">
        <Info className="w-4 h-4 text-[var(--primary)] mt-0.5 flex-shrink-0" />
        <p className="text-xs text-[var(--fg-3)]">
          {t('settings.materialCategories.info')}
        </p>
      </div>

      {/* Search bar */}
      <div className="relative">
        <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4 text-[var(--fg-4)]" />
        <input
          type="text"
          placeholder={t('settings.materialCategories.searchPlaceholder')}
          value={searchTerm}
          onChange={e => setSearchTerm(e.target.value)}
          className="phopy-input w-full pl-9 pr-4"
        />
        {searchTerm && (
          <button onClick={() => setSearchTerm('')} className="absolute right-3 top-1/2 -translate-y-1/2 text-[var(--fg-4)] hover:text-[var(--fg-2)]">
            <X className="w-4 h-4" />
          </button>
        )}
      </div>

      {/* Categories List */}
      <div className="phopy-card overflow-hidden">
        <div className="p-4 border-b border-[var(--border)] flex items-center gap-2">
          <Package className="w-4 h-4 text-[var(--primary)]" />
          <span className="text-sm font-medium text-[var(--fg-2)]">{t('settings.materialCategories.listTitle')}</span>
          <span className="px-2 py-0.5 bg-[var(--primary-soft)] text-[var(--primary)] text-xs rounded-full">
            {t('settings.materialCategories.itemCount', { count: categories.length })}
          </span>
        </div>

        {loading ? (
          <div className="p-6 text-center text-[var(--fg-4)] text-sm">{t('common.loading')}</div>
        ) : filtered.length === 0 ? (
          <div className="p-6 text-center">
            <Tag className="w-10 h-10 text-[var(--fg-4)] mx-auto mb-2" />
            <p className="text-[var(--fg-4)] text-sm">{t('settings.materialCategories.empty')}</p>
            <p className="text-[var(--fg-4)] text-xs mt-1">{t('settings.materialCategories.emptyHint')}</p>
          </div>
        ) : (
          <div className="divide-y divide-[var(--border)]/30">
            {filtered.map((c) => (
              <motion.div
                key={c.id}
                initial={{ opacity: 0 }}
                animate={{ opacity: 1 }}
                className="flex items-center gap-3 px-4 py-3 hover:bg-[var(--surface-2)] transition-colors"
              >
                <div className="flex items-center gap-3 flex-1 min-w-0">
                  <div className="w-10 h-10 rounded-lg bg-phopy-indigo/10 flex items-center justify-center flex-shrink-0">
                    <Tag className="w-4 h-4 text-[var(--primary)]" />
                  </div>
                  <div className="min-w-0">
                    <div className="flex items-center gap-2">
                      <span className="text-[var(--fg-2)] font-medium text-sm">{c.name}</span>
                      <span className="px-2 py-0.5 bg-[var(--primary-soft)] border border-phopy-indigo/30 rounded text-[11px] text-[var(--primary)] font-mono font-bold tracking-wide">{c.code}</span>
                      <span className={`px-1.5 py-0.5 rounded text-[10px] font-bold uppercase ${
                        c.itemType === 'finished' ? 'bg-emerald-500/10 text-emerald-500 border border-emerald-500/30' :
                        c.itemType === 'wip' ? 'bg-amber-500/10 text-amber-500 border border-amber-500/30' :
                        c.itemType === 'service' ? 'bg-purple-500/10 text-purple-500 border border-purple-500/30' :
                        'bg-blue-500/10 text-blue-500 border border-blue-500/30'
                      }`}>
                        {c.itemType || 'raw'}
                      </span>
                    </div>
                    <div className="flex items-center gap-2 text-xs text-[var(--fg-4)] mt-0.5">
                      <span>{t('settings.materialCategories.defaultUnit', { unit: ul(c.defaultUnit) })}</span>
                      {c.description && <span className="truncate max-w-[200px]">· {c.description}</span>}
                    </div>
                  </div>
                </div>
                <div className="flex items-center gap-1 flex-shrink-0">
                  <button
                    onClick={() => openEdit(c)}
                    className="p-1.5 text-[var(--fg-3)] hover:text-[var(--primary)] hover:bg-phopy-indigo/10 rounded-lg transition-colors"
                    title={t('common.edit')}
                  >
                    <Edit2 className="w-3.5 h-3.5" />
                  </button>
                  <button
                    onClick={() => handleDelete(c.id, c.name)}
                    className="p-1.5 text-[var(--fg-3)] hover:text-danger hover:bg-[var(--danger-soft)] rounded-lg transition-colors"
                    title={t('common.delete')}
                  >
                    <Trash2 className="w-3.5 h-3.5" />
                  </button>
                </div>
              </motion.div>
            ))}
          </div>
        )}
      </div>

      {/* ── MODAL FORM ── */}
      <AnimatePresence>
        {showForm && (
          <motion.div
            initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
            className="fixed inset-0 bg-[var(--fg-1)]/70 backdrop-blur-sm z-50 flex items-center justify-center p-4"
            onClick={closeForm}
          >
            <motion.div
              initial={{ scale: 0.95, opacity: 0 }} animate={{ scale: 1, opacity: 1 }} exit={{ scale: 0.95, opacity: 0 }}
              onClick={e => e.stopPropagation()}
              className="phopy-card w-full max-w-md"
            >
              <div className="flex items-center justify-between p-5 border-b border-[var(--border)]">
                <div className="flex items-center gap-2">
                  <Tag className="w-5 h-5 text-[var(--primary)]" />
                  <h3 className="font-semibold text-[var(--fg-1)]">
                    {editTarget ? t('settings.materialCategories.modal.titleEdit') : t('settings.materialCategories.modal.titleCreate')}
                  </h3>
                </div>
                <button onClick={closeForm} className="text-[var(--fg-3)] hover:text-[var(--fg-2)] transition-colors">
                  <X className="w-5 h-5" />
                </button>
              </div>

              <div className="p-5 space-y-4">
                <div className="grid grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs text-[var(--fg-3)] mb-1.5">{t('settings.materialCategories.modal.codeLabel')}</label>
                    <input
                      type="text"
                      value={code}
                      onChange={e => setCode(e.target.value)}
                      disabled={!!editTarget}
                      placeholder={t('settings.materialCategories.modal.codePlaceholder')}
                      className="phopy-input w-full disabled:opacity-50"
                    />
                  </div>
                  <div>
                    <label className="block text-xs text-[var(--fg-3)] mb-1.5">{t('settings.materialCategories.modal.unitLabel')}</label>
                    <SearchableDropdown
                      value={defaultUnit}
                      onChange={setDefaultUnit}
                      options={VALID_UNITS.map(u => ({ id: u, label: ul(u), searchText: `${u} ${UNIT_LABELS[u] || ''}` }))}
                      placeholder={t('settings.materialCategories.modal.unitPlaceholder')}
                      className="w-full"
                    />
                  </div>
                </div>

                <div>
                  <label className="block text-xs text-[var(--fg-3)] mb-1.5">{t('settings.materialCategories.modal.typeLabel', 'ประเภทสินค้า')}</label>
                  <select
                    value={itemType}
                    onChange={e => setItemType(e.target.value as any)}
                    className="phopy-input w-full"
                  >
                    <option value="raw">{t('settings.materialCategories.type.raw', 'วัตถุดิบ (Raw Material)')}</option>
                    <option value="wip">{t('settings.materialCategories.type.wip', 'สินค้ากึ่งสำเร็จรูป (WIP)')}</option>
                    <option value="finished">{t('settings.materialCategories.type.finished', 'สินค้าสำเร็จรูป (Finished Goods)')}</option>
                    <option value="service">{t('settings.materialCategories.type.service', 'บริการ (Service)')}</option>
                  </select>
                </div>

                <div>
                  <label className="block text-xs text-[var(--fg-3)] mb-1.5">{t('settings.materialCategories.modal.nameLabel')}</label>
                  <input
                    type="text"
                    value={name}
                    onChange={e => setName(e.target.value)}
                    placeholder={t('settings.materialCategories.modal.namePlaceholder')}
                    className="phopy-input w-full"
                  />
                </div>

                <div>
                  <label className="block text-xs text-[var(--fg-3)] mb-1.5">{t('settings.materialCategories.modal.descriptionLabel')}</label>
                  <input
                    type="text"
                    value={description}
                    onChange={e => setDescription(e.target.value)}
                    placeholder={t('settings.materialCategories.modal.descriptionPlaceholder')}
                    className="phopy-input w-full"
                  />
                </div>

                <div className="flex gap-3 pt-1">
                  <button onClick={closeForm} className="flex-1 py-2.5 border border-[var(--border)] text-[var(--fg-2)] hover:text-[var(--fg-1)] rounded-lg text-sm transition-colors">
                    {t('common.cancel')}
                  </button>
                  <button
                    onClick={handleSave}
                    disabled={saving}
                    className="flex-1 py-2.5 bg-phopy-indigo hover:bg-phopy-indigo-600 disabled:opacity-50 text-white rounded-lg text-sm font-medium transition-colors flex items-center justify-center gap-2"
                  >
                    {saving ? <span className="animate-pulse">{t('settings.materialCategories.modal.saving')}</span> : <><Save className="w-4 h-4" />{t('common.save')}</>}
                  </button>
                </div>
              </div>
            </motion.div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  )
}
