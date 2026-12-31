# Sourced by the guard, provider drills, live test and artifact scan steps only.
settings_dir="${RUNNER_TEMP:?}/drill-settings"
if [[ $1 == create ]]; then
  umask 077
  mkdir "$settings_dir"
  openssl rand -hex 32 > "$settings_dir/payload"
  openssl rand -hex 16 > "$settings_dir/ledger"
  openssl genpkey -algorithm ED25519 -out "$settings_dir/private"
  openssl pkey -in "$settings_dir/private" -pubout -out "$settings_dir/public"
fi

mask_live_settings() {
  # PEM spans multiple lines. Register each line before another step can log it.
  for file in "$settings_dir"/*; do
    while IFS= read -r line; do
      printf '::add-mask::%s\n' "$line"
    done < "$file"
  done
}

export WAL_AES_GCM_KEY_HEX WAL_CHECKPOINT_LEDGER_ID WAL_CHECKPOINT_PUBLIC_KEY_PEM WAL_CHECKPOINT_PRIVATE_KEY_PEM
WAL_AES_GCM_KEY_HEX=$(<"$settings_dir/payload")
WAL_CHECKPOINT_LEDGER_ID=$(<"$settings_dir/ledger")
WAL_CHECKPOINT_PUBLIC_KEY_PEM=$(<"$settings_dir/public")
if [[ $1 == remove ]]; then
  rm "$settings_dir"/{payload,ledger,public}
  rmdir "$settings_dir"
else
  WAL_CHECKPOINT_PRIVATE_KEY_PEM=$(<"$settings_dir/private")
fi
