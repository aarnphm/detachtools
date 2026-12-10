{config}: let
  configuredTheme = config.home.sessionVariables.XDG_SYSTEM_THEME or null;
  systemTheme =
    if builtins.elem configuredTheme ["light" "dark"]
    then configuredTheme
    else "auto";
in {
  inherit systemTheme;
  ghosttyTheme =
    if systemTheme == "auto"
    then "dark:Flexoki Dark,light:Flexoki Light"
    else if systemTheme == "dark"
    then "Flexoki Dark"
    else "Flexoki Light";
  isAutomatic = systemTheme == "auto";
  isDark = systemTheme == "dark";
}
