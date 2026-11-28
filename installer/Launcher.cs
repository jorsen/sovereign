// "SovereignSetup.exe": installs Sovereign on a PC that has nothing on it.
//   1. Downloads Node.js (a private copy in <folder>\node, checked against
//      the official SHA-256) unless the PC already has Node 22+.
//   2. Downloads the app's code from GitHub (no Git needed) into
//      %LOCALAPPDATA%\Sovereign -- or uses the folder it sits in when that
//      is already a copy of the app (it has install.bat).
//   3. Runs install.bat (packages, settings, background start, shortcuts).
// Running it again updates the code and keeps the settings (.env files).
// Rebuild with installer\build.bat.
using System;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Net;
using System.Security.Cryptography;

class Launcher
{
    const string NodeVersion = "v24.13.1";
    const string NodeZip = "node-v24.13.1-win-x64.zip";
    const string NodeSha256 = "fba577c4bb87df04d54dd87bbdaa5a2272f1f99a2acbf9152e1a91b8b5f0b279";
    const string LatestShaUrl = "https://api.github.com/repos/jorsen/sovereign/commits/main";
    const string CodeZipUrl = "https://codeload.github.com/jorsen/sovereign/zip/";

    // Never overwritten by an update: settings, packages, logs, Node itself.
    static readonly string[] Keep = { ".env", @"discord-bot\.env", "node_modules", @"discord-bot\node_modules", "logs", "node", ".git", ".version" };

    static int Main()
    {
        Console.Title = "Sovereign setup";
        try
        {
            ServicePointManager.SecurityProtocol = SecurityProtocolType.Tls12;
            Console.WriteLine();
            Console.WriteLine("==============================================");
            Console.WriteLine("  Sovereign setup");
            Console.WriteLine("==============================================");
            Console.WriteLine();

            string here = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');
            bool inCheckout = File.Exists(Path.Combine(here, "install.bat")) && Directory.Exists(Path.Combine(here, "lib"));
            string appData = Environment.GetEnvironmentVariable("LOCALAPPDATA");
            if (string.IsNullOrEmpty(appData)) appData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            string dir = inCheckout ? here : Path.Combine(appData, "Sovereign");
            Directory.CreateDirectory(dir);
            Console.WriteLine("Folder: " + dir);
            Console.WriteLine();

            if (!inCheckout) DownloadCode(dir);
            EnsureNode(dir);

            Console.WriteLine();
            var psi = new ProcessStartInfo("cmd.exe", "/c \"\"" + Path.Combine(dir, "install.bat") + "\"\"")
            {
                WorkingDirectory = dir,
                UseShellExecute = false,
            };
            using (var p = Process.Start(psi))
            {
                p.WaitForExit();
                return p.ExitCode;
            }
        }
        catch (Exception e)
        {
            Console.WriteLine();
            Console.WriteLine("Setup failed: " + e.Message);
            Console.WriteLine("Check the internet connection and run SovereignSetup.exe again.");
            Console.WriteLine("Press any key to close.");
            Console.ReadKey();
            return 1;
        }
    }

    static void DownloadCode(string dir)
    {
        Console.WriteLine("[setup] Downloading the latest Sovereign app...");
        string tmp = Path.Combine(Path.GetTempPath(), "sovereign-setup-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tmp);
        try
        {
            // The exact version, so the updater (scripts\update.js) knows what is installed.
            string sha;
            using (var wc = new WebClient())
            {
                wc.Headers.Add("User-Agent", "SovereignSetup");
                wc.Headers.Add("Accept", "application/vnd.github.sha");
                sha = wc.DownloadString(LatestShaUrl).Trim();
            }
            string zip = Path.Combine(tmp, "code.zip");
            Download(CodeZipUrl + sha, zip);
            string extracted = Path.Combine(tmp, "x");
            ZipFile.ExtractToDirectory(zip, extracted);
            string[] tops = Directory.GetDirectories(extracted); // GitHub wraps it in "sovereign-main"
            if (tops.Length != 1) throw new Exception("unexpected download contents");
            CopyTree(tops[0], dir, "");
            File.WriteAllText(Path.Combine(dir, ".version"), sha + "\n");
            Console.WriteLine("[setup] App files ready (" + sha.Substring(0, 7) + "). It updates itself from now on.");
        }
        finally
        {
            try { Directory.Delete(tmp, true); } catch { }
        }
    }

    static void CopyTree(string src, string dst, string rel)
    {
        Directory.CreateDirectory(dst);
        foreach (string f in Directory.GetFiles(src))
        {
            string name = Path.GetFileName(f);
            if (IsKept(Path.Combine(rel, name))) continue;
            File.Copy(f, Path.Combine(dst, name), true);
        }
        foreach (string d in Directory.GetDirectories(src))
        {
            string name = Path.GetFileName(d);
            if (IsKept(Path.Combine(rel, name))) continue;
            CopyTree(d, Path.Combine(dst, name), Path.Combine(rel, name));
        }
    }

    static bool IsKept(string rel)
    {
        foreach (string k in Keep) if (string.Equals(k, rel, StringComparison.OrdinalIgnoreCase)) return true;
        return false;
    }

    static void EnsureNode(string dir)
    {
        string nodeDir = Path.Combine(dir, "node");
        if (File.Exists(Path.Combine(nodeDir, "node.exe")))
        {
            Console.WriteLine("[setup] Node.js: already here.");
            return;
        }
        int major = SystemNodeMajor();
        if (major >= 22)
        {
            Console.WriteLine("[setup] Node.js: this PC already has version " + major + ".");
            return;
        }
        Console.WriteLine("[setup] Downloading Node.js " + NodeVersion + " (about 30 MB)...");
        string tmp = Path.Combine(Path.GetTempPath(), "sovereign-node-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tmp);
        try
        {
            string zip = Path.Combine(tmp, NodeZip);
            Download("https://nodejs.org/dist/" + NodeVersion + "/" + NodeZip, zip);
            if (!string.Equals(Sha256(zip), NodeSha256, StringComparison.OrdinalIgnoreCase))
                throw new Exception("the Node.js download was damaged (checksum mismatch)");
            string extracted = Path.Combine(tmp, "x");
            ZipFile.ExtractToDirectory(zip, extracted);
            Directory.Move(Directory.GetDirectories(extracted)[0], nodeDir);
            Console.WriteLine("[setup] Node.js ready.");
        }
        finally
        {
            try { Directory.Delete(tmp, true); } catch { }
        }
    }

    static int SystemNodeMajor()
    {
        try
        {
            var psi = new ProcessStartInfo("cmd.exe", "/c node -p process.versions.node")
            {
                UseShellExecute = false,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                CreateNoWindow = true,
            };
            using (var p = Process.Start(psi))
            {
                string v = p.StandardOutput.ReadToEnd().Trim();
                p.WaitForExit();
                int dot = v.IndexOf('.');
                int major;
                return p.ExitCode == 0 && dot > 0 && int.TryParse(v.Substring(0, dot), out major) ? major : 0;
            }
        }
        catch { return 0; }
    }

    static void Download(string url, string file)
    {
        using (var wc = new WebClient())
        {
            wc.Headers.Add("User-Agent", "SovereignSetup");
            wc.DownloadFile(url, file);
        }
    }

    static string Sha256(string file)
    {
        using (var s = File.OpenRead(file))
        using (var sha = SHA256.Create())
            return BitConverter.ToString(sha.ComputeHash(s)).Replace("-", "").ToLowerInvariant();
    }
}
