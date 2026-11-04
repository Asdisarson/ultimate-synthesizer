/**
 * A select the mixer uses for a pick (#96): the preset select's look, and it
 * lets go of focus after a pick, as every select in the window does, so the
 * keys typed next play (51.7). Options may be grouped.
 */
import type { ReactNode } from 'react'
import { ChevronIcon } from '../icons.js'

export interface SelectOption<T extends string> {
  readonly id: T
  readonly label: string
}

export interface SelectGroup<T extends string> {
  readonly label: string
  readonly options: readonly SelectOption<T>[]
}

export function MixerSelect<T extends string>({
  label,
  options,
  groups,
  value,
  onChange,
  className,
  children,
}: {
  label: string
  options?: readonly SelectOption<T>[]
  groups?: readonly SelectGroup<T>[]
  value: T
  onChange: (value: T) => void
  className?: string
  children?: ReactNode
}) {
  const option = (item: SelectOption<T>) => (
    <option key={item.id} value={item.id}>
      {item.label}
    </option>
  )
  return (
    <label className={`preset-select mixer-select${className ? ` ${className}` : ''}`}>
      <span className="visually-hidden">{label}</span>
      <select
        value={value}
        aria-label={label}
        onChange={(event) => {
          const next = event.currentTarget.value as T
          event.currentTarget.blur()
          onChange(next)
        }}
      >
        {children}
        {options?.map(option)}
        {groups?.map((group) => (
          <optgroup key={group.label} label={group.label}>
            {group.options.map(option)}
          </optgroup>
        ))}
      </select>
      <ChevronIcon />
    </label>
  )
}
