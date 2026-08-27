export function MasterVolume({
  db,
  disabled,
  onChange,
}: {
  db: number
  disabled: boolean
  onChange: (db: number) => void
}) {
  return (
    <div className="master-volume">
      <label htmlFor="master-volume">
        master <span className="volume-value">{db.toFixed(1)} dB</span>
      </label>
      <input
        id="master-volume"
        type="range"
        min={-60}
        max={6}
        step={0.5}
        value={db}
        disabled={disabled}
        onChange={(event) => onChange(Number(event.target.value))}
      />
    </div>
  )
}
