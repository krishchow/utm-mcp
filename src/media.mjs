// Builds the small ISO images that make an operating system install itself: a cloud-init seed for
// Linux, and an answer file plus UTM's guest tools for Windows.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { HDIUTIL, run } from "./exec.mjs";
import { MEDIA_DIR } from "./policy.mjs";

async function makeIso(sourceDir, isoPath, volumeName) {
  rmSync(isoPath, { force: true });
  const result = await run(HDIUTIL, ["makehybrid", "-quiet", "-iso", "-joliet", "-default-volume-name", volumeName, "-o", isoPath, sourceDir], { timeoutMs: 300_000 });
  if (result.code !== 0) throw new Error(`Could not build ${isoPath}: ${result.stderr.trim()}`);
}

export function mediaDir(vmName) {
  const dir = join(MEDIA_DIR, vmName);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

export function removeMedia(vmName) {
  rmSync(join(MEDIA_DIR, vmName), { recursive: true, force: true });
}

/**
 * A cloud-init NoCloud seed: a volume labelled "cidata" holding meta-data and user-data.
 * UTM copies it into the VM, so the caller deletes the returned directory afterwards.
 */
export async function buildLinuxSeed({ name, user, sshPublicKey }) {
  const work = mkdtempSync(join(tmpdir(), "utm-mcp-seed-"));
  const seed = join(work, "seed");
  mkdirSync(seed);
  writeFileSync(join(seed, "meta-data"), `instance-id: ${name}-${Date.now()}\nlocal-hostname: ${name}\n`);
  const userData = [
    "#cloud-config",
    "users:",
    `  - name: ${user}`,
    "    shell: /bin/bash",
    "    sudo: ALL=(ALL) NOPASSWD:ALL",
    ...(sshPublicKey ? ["    ssh_authorized_keys:", `      - ${sshPublicKey}`] : []),
    "package_update: true",
    "packages:",
    "  - qemu-guest-agent",
    "runcmd:",
    "  - systemctl enable --now qemu-guest-agent",
    "",
  ];
  writeFileSync(join(seed, "user-data"), userData.join("\n"));
  const iso = join(work, "seed.iso");
  await makeIso(seed, iso, "cidata");
  return { iso, cleanup: () => rmSync(work, { recursive: true, force: true }) };
}

const GUEST_TOOLS_DIR = join(homedir(), "Library/Containers/com.utmapp.UTM/Data/Library/Application Support/GuestSupportTools");

function findGuestToolsIso() {
  if (!existsSync(GUEST_TOOLS_DIR)) return null;
  const iso = readdirSync(GUEST_TOOLS_DIR).filter((file) => /^utm-guest-tools.*\.iso$/.test(file)).sort().pop();
  return iso ? join(GUEST_TOOLS_DIR, iso) : null;
}

const xml = (value) => String(value).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const component = (name, body) =>
  `    <component name="${name}" processorArchitecture="arm64" publicKeyToken="31bf3856ad364e35" language="neutral" versionScope="nonSxS">\n${body}\n    </component>`;

const command = (tag, order, line) =>
  `        <${tag} wcm:action="add"><Order>${order}</Order><${tag === "SynchronousCommand" ? "CommandLine" : "Path"}>${xml(line)}</${tag === "SynchronousCommand" ? "CommandLine" : "Path"}></${tag}>`;

/** An answer file that takes Windows 11 on ARM from the installer to a logged-in desktop with no questions. */
export function windowsAnswerFile({ computerName, username, password, edition, productKey }) {
  const locale = "<InputLocale>en-US</InputLocale><SystemLocale>en-US</SystemLocale><UILanguage>en-US</UILanguage><UserLocale>en-US</UserLocale>";
  const bypass = ["BypassCPUCheck", "BypassRAMCheck", "BypassSecureBootCheck", "BypassTPMCheck"].map((check, index) =>
    command("RunSynchronousCommand", index + 1, `reg add HKLM\\System\\Setup\\LabConfig /v ${check} /t REG_DWORD /d 1 /f`),
  );
  // The support disc's drive letter is not known in advance, so look for it.
  const tools = 'cmd /c "for %d in (D E F G H I J K) do if exist %d:\\utm-mcp\\utm-guest-tools.exe start /wait %d:\\utm-mcp\\utm-guest-tools.exe /S"';
  return `<?xml version="1.0" encoding="utf-8"?>
<unattend xmlns="urn:schemas-microsoft-com:unattend" xmlns:wcm="http://schemas.microsoft.com/WMIConfig/2002/State">
  <settings pass="windowsPE">
${component("Microsoft-Windows-International-Core-WinPE", `      <SetupUILanguage><UILanguage>en-US</UILanguage></SetupUILanguage>${locale}`)}
${component(
  "Microsoft-Windows-Setup",
  `      <RunSynchronous>
${bypass.join("\n")}
      </RunSynchronous>
      <DiskConfiguration>
        <Disk wcm:action="add">
          <DiskID>0</DiskID>
          <WillWipeDisk>true</WillWipeDisk>
          <CreatePartitions>
            <CreatePartition wcm:action="add"><Order>1</Order><Type>EFI</Type><Size>300</Size></CreatePartition>
            <CreatePartition wcm:action="add"><Order>2</Order><Type>MSR</Type><Size>16</Size></CreatePartition>
            <CreatePartition wcm:action="add"><Order>3</Order><Type>Primary</Type><Extend>true</Extend></CreatePartition>
          </CreatePartitions>
          <ModifyPartitions>
            <ModifyPartition wcm:action="add"><Order>1</Order><PartitionID>1</PartitionID><Format>FAT32</Format><Label>System</Label></ModifyPartition>
            <ModifyPartition wcm:action="add"><Order>2</Order><PartitionID>3</PartitionID><Format>NTFS</Format><Label>Windows</Label><Letter>C</Letter></ModifyPartition>
          </ModifyPartitions>
        </Disk>
      </DiskConfiguration>
      <ImageInstall>
        <OSImage>
          <InstallTo><DiskID>0</DiskID><PartitionID>3</PartitionID></InstallTo>
          <InstallFrom><MetaData wcm:action="add"><Key>/IMAGE/NAME</Key><Value>${xml(edition)}</Value></MetaData></InstallFrom>
        </OSImage>
      </ImageInstall>
      <UserData>
        <AcceptEula>true</AcceptEula>
        <ProductKey><Key>${xml(productKey)}</Key><WillShowUI>OnError</WillShowUI></ProductKey>
      </UserData>`,
)}
  </settings>
  <settings pass="specialize">
${component("Microsoft-Windows-Shell-Setup", `      <ComputerName>${xml(computerName)}</ComputerName><TimeZone>UTC</TimeZone>`)}
${component(
  "Microsoft-Windows-Deployment",
  `      <RunSynchronous>
${command("RunSynchronousCommand", 1, "reg add HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\OOBE /v BypassNRO /t REG_DWORD /d 1 /f")}
      </RunSynchronous>`,
)}
  </settings>
  <settings pass="oobeSystem">
${component("Microsoft-Windows-International-Core", `      ${locale}`)}
${component(
  "Microsoft-Windows-Shell-Setup",
  `      <OOBE>
        <HideEULAPage>true</HideEULAPage>
        <HideOEMRegistrationScreen>true</HideOEMRegistrationScreen>
        <HideOnlineAccountScreens>true</HideOnlineAccountScreens>
        <HideWirelessSetupInOOBE>true</HideWirelessSetupInOOBE>
        <HideLocalAccountScreen>true</HideLocalAccountScreen>
        <ProtectYourPC>3</ProtectYourPC>
      </OOBE>
      <UserAccounts>
        <LocalAccounts>
          <LocalAccount wcm:action="add">
            <Name>${xml(username)}</Name>
            <Group>Administrators</Group>
            <Password><Value>${xml(password)}</Value><PlainText>true</PlainText></Password>
          </LocalAccount>
        </LocalAccounts>
      </UserAccounts>
      <AutoLogon>
        <Enabled>true</Enabled>
        <Username>${xml(username)}</Username>
        <Password><Value>${xml(password)}</Value><PlainText>true</PlainText></Password>
        <LogonCount>3</LogonCount>
      </AutoLogon>
      <FirstLogonCommands>
${command("SynchronousCommand", 1, tools)}
${command("SynchronousCommand", 2, 'cmd /c "echo done > C:\\utm-mcp-setup-complete.txt"')}
      </FirstLogonCommands>`,
)}
  </settings>
</unattend>
`;
}

/**
 * The disc Windows Setup reads its answers from, with UTM's guest tools (drivers and the QEMU guest
 * agent) beside them. It stays attached through the install, so it lives in the broker's media
 * directory rather than a temporary one. It contains the account password in plain text until
 * detach_media removes it.
 */
export async function buildWindowsSupport(vmName, answers) {
  const toolsIso = findGuestToolsIso();
  if (!toolsIso) {
    throw new Error(
      "UTM's Windows guest tools have not been downloaded on this Mac. In UTM, open any Windows VM's drive menu and choose " +
        '"Install Windows Guest Tools…" once, then try again.',
    );
  }
  const dir = mediaDir(vmName);
  const stage = join(dir, "stage");
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(join(stage, "utm-mcp"), { recursive: true });
  writeFileSync(join(stage, "autounattend.xml"), windowsAnswerFile(answers));

  const mount = mkdtempSync(join(tmpdir(), "utm-mcp-tools-"));
  const attached = await run(HDIUTIL, ["attach", "-readonly", "-nobrowse", "-mountpoint", mount, toolsIso], { timeoutMs: 60_000 });
  if (attached.code !== 0) throw new Error(`Could not open UTM's guest tools image: ${attached.stderr.trim()}`);
  try {
    cpSync(join(mount, "utm-guest-tools.exe"), join(stage, "utm-mcp", "utm-guest-tools.exe"));
  } finally {
    await run(HDIUTIL, ["detach", mount, "-force"], { timeoutMs: 60_000 });
    rmSync(mount, { recursive: true, force: true });
  }

  const iso = join(dir, "support.iso");
  await makeIso(stage, iso, "UTMMCP");
  rmSync(stage, { recursive: true, force: true });
  return iso;
}
