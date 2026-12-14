import { useEffect, useState } from 'react'
import { invoke } from '@tauri-apps/api/core'
import { openUrl } from '@tauri-apps/plugin-opener'

import { Group, Note, Pane, Row } from './controls'
import { ArrowUpRight } from '../components/Icons'
import { describeCliUpdate } from '../lib/cliUpdate'
import { relativePast } from '../lib/dates'
import { t, useI18nRevision } from '../lib/i18n'
import {
  EMPTY_UPDATE, badgeAction, checkUpdates, runUpdateAction, subscribeUpdate, updateCli, type UpdateState,
} from '../lib/update'
import { track } from '../lib/telemetry'

/// The mac's AboutSettingsTab: a brand hero, the version with a Check for Updates button,
/// the three links, and the licence line. A signed build installs what the check finds in one
/// click; otherwise the reader is sent to the release page and given the command that installs
/// it. See src-tauri/src/update.rs.

const LINKS = [
  { title: 'GitHub', url: 'https://github.com/getagentseal/codeburn' },
  { title: 'Website', url: 'https://codeburn.app' },
  { title: 'Issues', url: 'https://github.com/getagentseal/codeburn/issues' },
]

type Props = {
  /// A deep link's anchor. The tray's "Check for Updates" lands here on `about#check`, and
  /// a check the reader asked for from a menu should not wait for a second click.
  anchor?: string | null
}

export function AboutPane({ anchor }: Props) {
  const [version, setVersion] = useState('')
  const [update, setUpdate] = useState<UpdateState>(EMPTY_UPDATE)

  useEffect(() => {
    invoke<string>('app_version').then(setVersion).catch(() => {})
  }, [])
  useEffect(() => subscribeUpdate(setUpdate), [])
  useI18nRevision()
  useEffect(() => {
    if (anchor === 'check') void checkUpdates(true)
  }, [anchor])

  const status = update.status
  const storeManaged = status?.storeManaged ?? false
  const appUpdate = (status?.updateAvailable ?? false) && !storeManaged
  const cliUpdate = status?.cliUpdateAvailable ?? false
  const oneClick = status?.installRoute === 'oneClick'
  const action = badgeAction(update)
  const cliNote = describeCliUpdate(update.cliUpdate, t, status?.cliUpdateCommand ?? '')
  const busy = update.downloading || update.cliUpdate.running

  return (
    <Pane>
      <div className="stg-hero">
        <div className="stg-hero-mark" aria-hidden="true">
          <svg width="56" height="56" viewBox="60 40 880 920">
            <defs>
              <linearGradient id="about-flame" gradientUnits="userSpaceOnUse" x1="300" y1="70" x2="620" y2="930">
                <stop stopColor="#ffc23d" />
                <stop offset=".5" stopColor="#ff7a1a" />
                <stop offset="1" stopColor="#e8452a" />
              </linearGradient>
            </defs>
            <path fill="url(#about-flame)" fillRule="evenodd" d={MARK_PATH} />
          </svg>
        </div>
        <div className="stg-hero-name">CodeBurn</div>
        <div className="stg-hero-version">{version ? `Version ${version}` : 'Version'}</div>
        <div className="stg-hero-tagline">Your AI Bill, Itemized</div>
      </div>

      <Group title="Updates">
        <Row
          label={version ? `Version ${version}` : 'Version'}
          hint={lastChecked(update)}
          control={storeManaged ? null : (
            <>
              {appUpdate && (
                <button
                  type="button"
                  className="btn btn-prominent"
                  disabled={busy}
                  onClick={() => { track('update_click', { action }); runUpdateAction(action, status) }}
                >
                  {!oneClick ? 'Download from GitHub'
                    : status?.readyToInstall ? 'Restart to Update'
                    : update.cliUpdate.running ? t('Updating the CLI...')
                    : update.downloading ? 'Downloading...' : 'Update'}
                </button>
              )}
              <button
                type="button"
                className="btn"
                disabled={update.checking}
                onClick={() => { track('update_click', { action: 'check' }); void checkUpdates(true) }}
              >
                {update.checking ? 'Checking...' : 'Check for Updates'}
              </button>
            </>
          )}
        />
        {appUpdate && !oneClick && status && (
          <CommandRow
            label="Or install it from a terminal"
            hint="Downloads the same release, checks it and runs the installer."
            command={status.appUpdateCommand}
          />
        )}
        {cliUpdate && status && !(appUpdate && oneClick) && (
          <Row
            label={t('Update CLI')}
            control={(
              <button
                type="button"
                className="btn"
                disabled={busy}
                onClick={() => { track('update_click', { action: 'cli' }); void updateCli() }}
              >
                {t('Update CLI')}
              </button>
            )}
          />
        )}
        {cliNote?.command && (
          <CommandRow label="Run it from a terminal" command={cliNote.command} />
        )}
        {cliNote && <Note>{cliNote.text}</Note>}
        <Note>{resultNote(update)}</Note>
      </Group>

      <Group
        title="Links"
        footer="Copyright 2026 Resham Joshi (iamtoruk) - AgentSeal. MIT License."
      >
        {LINKS.map(link => (
          <button
            key={link.title}
            type="button"
            className="stg-link-row"
            onClick={() => openUrl(link.url)}
          >
            <span className="stg-row-label">{link.title}</span>
            <span className="stg-link-arrow"><ArrowUpRight size={11} /></span>
          </button>
        ))}
      </Group>
    </Pane>
  )
}

/// A command the reader runs themselves, selectable and one click from the clipboard. The
/// same furniture the setup screen uses for the install command it cannot run either.
function CommandRow({ label, hint, command }: { label: string; hint?: string; command: string }) {
  const [copied, setCopied] = useState(false)
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(command)
      setCopied(true)
      setTimeout(() => setCopied(false), 1500)
    } catch {
      setCopied(false)
    }
  }
  return (
    <Row
      stacked
      label={label}
      hint={hint}
      control={(
        <div className="setup-command">
          <code>{command}</code>
          <button
            type="button"
            className="btn"
            aria-label={`Copy ${command} to the clipboard`}
            onClick={copy}
          >
            {copied ? 'Copied' : 'Copy'}
          </button>
        </div>
      )}
    />
  )
}

/// The three answers the mac's Check for Updates alert gives, in the pane rather than a
/// modal: up to date, an update is available, or the check failed and why.
function resultNote(update: UpdateState): string {
  const status = update.status
  if (!status) return update.checking ? 'Checking GitHub for a newer release...' : ''
  if (status.storeManaged) {
    const store = 'This copy came from the Microsoft Store, which keeps it up to date.'
    return status.cliUpdateAvailable && status.latestCliVersion
      ? `${store} CLI ${status.latestCliVersion} is available (you have ${status.installedCliVersion ?? 'none'}).`
      : `${store} There is nothing to check here.`
  }
  if (status.error) return `${status.failureStage === 'install' ? 'Update failed.' : 'Check failed.'} ${status.error}`
  const parts: string[] = []
  if (status.updateAvailable && status.latestVersion) {
    parts.push(`Version ${status.latestVersion} is available.`)
  }
  if (status.cliUpdateAvailable && status.latestCliVersion) {
    parts.push(`CLI ${status.latestCliVersion} is available (you have ${status.installedCliVersion ?? 'none'}).`)
  }
  if (parts.length === 0) {
    return `You are on the latest version (${status.currentVersion}).`
  }
  if (status.updateAvailable && status.installRoute !== 'oneClick') {
    parts.push(
      'These builds are unsigned and do not update themselves, so CodeBurn will not install one for you. Download it from GitHub and Windows will vet it before it runs.',
    )
    if (status.cliTooOld) {
      parts.push('Update the CLI first: the installed one is too old to install this app.')
    }
  }
  return parts.join(' ')
}

/// When GitHub last answered, cached or fresh. The check only spends a request every two
/// days, so a reader looking at an old date should be able to see that it is old.
function lastChecked(update: UpdateState): string {
  const at = update.status?.checkedAt
  if (!at) return ''
  return `Checked ${relativePast(new Date(at * 1000))}`
}

const MARK_PATH = 'M415.6 71.6L415.3 73.8L416.5 77.9L420.6 86.0L422.1 90.1L422.6 92.2L424.0 96.3L425.0 98.3L426.4 102.4L431.8 118.7L436.9 137.1L437.3 139.2L438.6 143.3L439.0 145.3L439.6 147.3L439.8 149.4L440.4 151.4L442.4 163.7L442.9 165.7L443.0 167.8L443.5 169.8L443.9 173.9L444.5 175.9L444.8 180.0L445.4 184.1L445.7 190.2L446.2 192.3L446.2 214.8L445.6 216.8L445.6 222.9L445.3 227.0L444.8 229.1L444.5 233.1L443.9 235.2L443.7 239.3L443.0 241.3L442.9 243.4L442.2 245.4L442.1 247.5L441.0 253.6L439.6 259.7L439.0 261.8L438.6 263.8L433.2 282.2L429.9 290.4L428.7 294.4L424.7 302.6L424.0 304.7L415.8 321.0L414.4 323.0L411.5 328.6L405.1 339.4L402.4 343.5L399.9 347.6L394.5 355.7L392.1 359.8L390.7 361.9L389.0 363.9L378.9 379.2L376.8 382.9L372.9 388.4L370.9 392.5L368.0 396.6L365.9 400.7L364.6 402.7L362.5 406.8L360.1 410.9L353.0 425.2L349.6 433.4L348.6 435.4L345.3 443.6L343.8 447.7L343.3 449.7L340.6 457.9L337.8 468.1L336.5 472.2L336.0 473.2L334.9 474.2L333.9 474.8L331.9 475.1L329.8 474.2L328.0 472.2L326.6 468.1L324.9 464.0L324.4 462.0L322.2 455.8L321.9 453.8L321.1 451.8L319.4 443.6L319.4 441.5L318.8 439.5L318.4 433.4L317.9 431.3L317.9 425.2L317.0 421.1L317.0 408.9L317.7 406.8L317.9 396.6L318.6 392.5L318.6 388.4L319.2 386.4L319.5 382.3L320.1 380.3L320.9 376.2L321.1 374.1L321.8 372.1L323.0 365.9L324.4 361.9L325.4 357.8L326.9 353.7L328.6 347.6L329.0 345.5L331.0 339.4L334.3 331.2L334.4 329.2L334.1 327.1L333.9 326.9L331.9 326.1L329.8 326.3L323.7 330.2L317.6 333.6L311.4 338.0L309.4 339.8L305.3 342.5L303.3 344.1L295.7 349.6L293.0 352.1L285.7 357.8L282.8 360.6L280.8 362.1L272.6 370.0L268.5 373.1L264.4 377.4L262.4 380.3L254.3 388.4L252.2 391.3L250.1 393.3L244.5 400.7L242.0 403.5L232.1 417.0L223.9 429.3L221.6 433.4L220.2 435.4L219.1 437.5L216.6 441.5L215.6 443.6L214.2 445.6L211.3 451.4L208.7 455.8L206.0 462.0L202.0 470.1L201.5 472.2L200.3 474.2L199.6 476.3L194.4 488.5L193.3 492.6L191.7 496.7L191.3 498.7L190.4 500.8L189.2 504.9L187.7 509.0L186.6 513.1L185.3 517.1L184.9 519.2L184.2 521.2L183.4 525.3L182.8 527.4L180.7 537.6L180.1 539.6L180.1 541.7L179.5 543.7L179.3 545.7L178.7 547.8L178.5 549.8L177.6 553.9L177.6 556.0L177.0 558.0L176.9 562.1L176.7 564.1L176.1 566.2L176.1 570.3L175.3 574.3L175.3 580.5L175.1 582.5L174.5 584.6L174.3 586.6L174.3 611.1L174.4 613.2L175.3 617.2L175.3 625.4L176.1 629.5L176.1 633.6L176.8 635.6L176.9 639.7L177.6 643.8L177.8 645.9L178.3 647.9L178.6 652.0L179.2 654.0L179.3 656.1L180.7 662.5L181.2 666.3L186.3 686.7L187.7 690.8L188.0 692.8L194.1 711.2L195.1 713.3L196.5 717.4L197.6 719.4L198.2 721.4L201.6 729.6L202.3 731.7L203.5 733.7L207.0 741.9L211.1 750.0L212.5 752.1L215.4 757.9L218.1 762.3L219.1 764.3L226.6 776.6L231.8 783.6L233.7 786.8L235.8 789.5L238.1 793.0L239.8 795.0L244.0 800.7L256.2 815.4L260.4 819.6L263.4 823.6L276.7 836.9L280.8 840.0L286.9 846.0L289.0 847.5L291.8 850.2L294.6 852.2L297.1 854.6L299.2 855.9L303.3 859.4L311.4 865.5L319.6 871.3L321.6 872.4L325.7 875.3L329.8 877.6L336.0 881.8L346.2 887.5L353.3 891.0L356.5 893.1L368.8 899.2L372.7 900.7L376.8 902.7L380.9 904.5L382.9 905.1L387.0 907.0L399.3 911.8L403.4 912.6L407.5 914.3L411.5 915.7L419.7 917.9L423.8 918.8L432.0 921.5L436.1 922.5L440.1 923.2L444.2 924.2L448.3 925.0L450.4 925.0L458.5 926.6L462.6 926.8L466.7 927.5L470.8 927.7L472.8 928.3L476.9 928.3L481.0 929.1L489.2 929.1L491.2 929.3L493.3 929.9L495.3 930.0L517.8 929.9L519.8 929.3L526.0 929.1L530.0 928.3L536.2 928.3L538.2 927.6L540.3 927.5L542.3 926.9L548.4 926.6L550.5 926.0L552.5 925.8L556.6 925.0L558.6 924.9L560.7 924.2L562.7 924.1L564.8 923.4L570.9 922.5L577.0 920.8L579.1 920.5L591.3 916.7L593.4 916.4L611.8 910.3L619.9 907.0L624.0 905.0L630.2 902.4L632.2 901.8L634.2 900.7L636.3 900.0L646.1 895.1L666.9 883.5L677.7 876.7L683.9 872.6L687.4 869.9L691.4 867.2L693.5 865.3L701.7 859.4L703.7 857.3L705.7 856.1L709.8 852.0L712.3 850.2L716.0 846.7L718.0 845.4L719.6 844.0L736.4 827.2L740.5 822.2L745.2 817.5L748.7 812.6L751.7 809.3L753.1 807.3L755.0 805.2L756.2 803.2L758.2 801.1L762.3 795.0L768.4 786.8L774.8 776.6L779.5 768.4L783.6 762.3L785.4 759.0L792.9 743.9L796.5 737.8L800.6 727.6L801.8 724.0L803.0 721.4L803.4 719.4L804.7 717.4L807.9 708.7L813.2 692.8L814.9 686.7L816.2 680.6L816.9 676.5L818.2 672.4L818.5 670.4L819.1 668.3L819.3 666.3L819.9 664.2L820.1 662.2L821.3 658.1L821.7 656.1L821.7 654.0L822.4 652.0L822.7 647.9L823.2 645.9L823.2 643.8L824.2 639.7L824.3 635.6L825.0 633.6L825.0 623.4L825.7 619.3L825.7 588.6L825.0 584.6L825.0 574.3L824.3 572.3L824.2 568.2L823.4 564.1L823.1 560.0L822.6 558.0L822.5 556.0L821.8 553.9L821.5 549.8L821.0 547.8L820.9 545.7L818.4 535.5L816.4 525.3L815.7 523.3L814.9 519.2L813.7 515.1L810.8 506.9L810.3 504.9L808.8 500.8L808.3 498.7L806.1 492.6L805.0 490.6L803.8 486.5L801.2 480.4L800.6 478.3L797.7 472.3L796.0 468.1L794.8 466.1L794.0 464.0L792.7 462.0L789.9 455.8L787.3 451.8L784.2 445.6L781.9 441.5L779.1 437.5L775.4 431.3L774.0 429.3L772.3 427.2L769.7 423.2L765.5 417.0L763.0 413.8L760.9 411.5L757.8 406.8L754.3 402.7L751.2 398.6L748.7 396.1L744.6 390.5L740.3 386.4L738.4 385.5L736.4 386.0L735.9 386.4L734.6 388.4L733.8 390.5L731.5 400.7L730.2 404.8L728.8 410.9L726.7 417.0L726.3 419.1L722.9 429.3L721.9 431.3L721.2 433.4L719.2 437.5L717.0 443.6L716.0 445.6L715.4 447.7L708.2 462.0L705.7 467.1L703.8 470.1L702.9 472.2L696.4 482.4L695.5 483.4L693.5 484.8L691.4 485.3L689.4 484.7L687.6 482.4L687.4 478.3L687.5 476.3L688.1 474.2L688.1 466.1L688.9 462.0L689.0 459.9L689.0 437.5L688.9 435.4L688.1 431.3L688.1 421.1L687.4 419.1L687.4 412.9L686.5 408.9L686.5 404.8L685.9 400.7L685.8 398.6L685.5 396.6L684.8 394.6L684.8 392.5L684.1 390.5L683.8 386.4L683.2 384.3L683.1 382.3L682.4 380.3L682.1 376.2L680.7 370.0L680.0 368.0L679.9 365.9L679.2 363.9L679.0 361.9L678.3 359.8L677.5 355.7L676.3 351.6L675.5 347.6L674.1 343.5L673.1 339.4L672.2 337.3L667.5 323.0L667.2 321.0L663.9 312.8L660.1 302.6L658.8 299.8L657.6 296.5L656.5 294.4L654.9 290.4L652.8 286.3L651.2 282.2L642.0 263.8L640.4 261.4L638.5 257.7L633.6 249.5L629.0 241.3L625.9 237.2L624.9 235.2L623.4 233.1L620.8 229.1L619.1 227.0L616.3 222.9L608.7 212.7L602.2 204.5L600.9 202.5L598.8 200.5L595.6 196.4L593.7 194.3L592.4 192.3L588.3 188.2L585.0 184.1L579.1 178.2L562.7 161.8L558.6 158.6L553.5 153.5L550.5 151.2L548.4 149.2L546.4 148.0L542.3 143.9L540.3 142.6L538.2 140.5L536.2 139.4L528.0 133.0L526.0 131.1L522.7 129.0L513.7 122.2L495.3 109.9L493.3 108.9L489.8 106.5L485.1 103.6L483.1 102.6L476.9 98.7L472.8 96.6L470.8 95.2L466.7 93.0L456.6 88.1L448.3 83.5L421.8 70.2L419.7 70.0L417.7 70.1ZM458.5 452.4L457.5 453.8L458.0 455.8L459.8 459.9L462.0 466.1L463.6 470.1L466.7 480.4L468.2 486.5L469.5 490.6L469.8 492.6L470.4 494.7L470.4 496.7L471.4 500.8L471.4 502.8L472.1 506.9L472.3 511.0L472.9 513.1L473.0 515.1L472.9 523.3L472.3 525.3L472.1 531.4L471.4 535.5L471.2 537.6L470.6 539.6L470.0 543.7L467.5 553.9L465.4 560.0L463.1 566.2L462.2 568.2L459.9 572.3L456.5 579.3L452.4 586.3L449.5 590.7L447.2 594.8L445.6 596.8L437.5 609.1L431.5 619.3L427.2 627.5L421.2 641.8L419.3 647.9L418.5 652.0L417.7 653.1L415.6 654.2L415.3 654.0L413.6 652.1L412.6 649.9L412.0 647.9L411.1 645.9L409.6 639.7L409.3 637.7L408.8 635.6L408.7 629.5L408.0 625.4L408.2 621.3L408.7 619.3L408.9 611.1L409.5 609.1L409.6 607.0L410.2 605.0L410.4 602.9L413.9 590.7L416.2 584.6L416.8 582.5L416.2 580.5L415.6 580.0L413.6 580.6L409.5 583.4L407.3 584.6L405.4 585.8L401.3 589.2L399.3 590.4L393.2 595.4L391.1 596.9L387.0 600.9L382.9 604.2L380.9 607.0L376.9 611.1L374.8 613.6L366.6 624.1L361.6 631.5L358.4 636.8L356.4 640.9L354.3 644.2L351.9 649.9L349.8 654.0L349.2 656.1L347.2 660.2L346.2 663.6L343.1 672.4L342.9 674.5L342.2 676.5L340.7 682.6L338.8 692.8L338.3 699.0L337.8 701.0L337.7 703.1L337.1 705.1L337.2 707.1L337.1 727.6L337.8 731.7L337.9 733.7L338.4 735.7L338.4 737.8L339.5 746.0L340.2 748.0L340.5 750.0L341.1 752.1L341.3 754.1L344.2 764.3L345.5 768.4L349.4 778.6L351.3 782.7L352.0 784.8L357.0 795.0L358.5 797.0L360.7 801.1L370.5 815.4L372.4 817.5L373.7 819.5L375.8 821.6L378.9 825.4L393.2 839.6L395.2 841.0L397.2 843.0L399.3 844.4L401.3 846.3L404.0 848.1L405.4 849.4L418.9 858.3L425.8 861.8L427.9 863.3L432.0 865.2L440.1 868.9L448.3 872.2L456.5 874.8L458.5 875.5L460.6 875.8L466.7 877.7L470.8 878.5L472.8 879.1L474.9 879.2L479.0 879.8L483.1 879.9L485.1 880.5L491.2 881.6L493.3 881.7L511.7 881.6L513.7 881.0L517.8 880.7L519.8 880.0L523.9 879.8L530.0 879.0L538.2 877.3L542.3 875.9L546.4 874.8L556.6 871.4L568.9 866.2L585.2 857.2L591.3 853.0L595.4 849.6L597.5 848.4L601.6 845.3L603.6 843.3L605.6 841.9L607.7 839.9L621.8 825.6L623.3 823.6L625.2 821.6L626.4 819.5L628.4 817.5L631.0 813.4L632.7 811.3L636.3 805.9L641.6 797.0L645.7 788.9L647.1 786.8L648.9 782.7L651.0 776.6L653.6 770.5L655.7 764.3L657.9 756.2L658.7 752.1L659.8 748.0L662.3 731.7L662.3 705.1L661.6 703.1L661.2 699.0L660.5 694.9L659.8 688.8L658.8 684.7L658.2 682.6L658.0 680.6L657.0 676.5L652.9 664.2L650.6 658.1L648.6 654.0L647.0 649.9L643.9 643.8L642.5 641.8L640.5 637.7L639.0 635.6L638.0 633.6L634.2 628.5L632.2 625.4L629.3 621.3L627.5 619.3L626.1 617.2L624.1 615.2L622.0 612.4L619.9 610.4L617.9 610.0L616.7 611.1L614.7 619.3L613.4 623.4L613.0 625.4L610.9 631.5L608.9 635.6L608.3 637.7L606.7 641.8L602.6 649.9L597.5 658.2L595.4 659.3L593.4 658.2L593.1 656.1L593.9 652.0L593.9 629.5L593.1 625.4L593.1 621.3L592.8 619.3L592.2 617.2L592.2 615.2L591.4 611.1L591.3 609.1L590.8 607.0L590.6 605.0L589.7 600.9L589.0 598.9L588.9 596.8L587.6 592.7L585.5 584.6L582.7 576.4L581.8 574.3L578.8 566.2L575.8 560.0L575.2 558.0L571.1 549.8L565.2 539.6L561.3 533.5L557.1 527.4L553.8 523.3L552.5 521.2L550.6 519.2L549.2 517.1L546.4 514.1L544.3 511.4L528.0 495.0L526.0 493.5L521.9 489.7L515.7 485.2L513.7 483.3L507.0 478.3L501.4 474.5L487.7 466.1L479.5 462.0L472.8 458.2L462.6 453.1L460.6 452.2Z'
