// "SovereignSetup.exe": a windowed installer for Sovereign -- no terminal.
//   1. Asks what this PC is: a Member PC (the website) or the Host PC (also
//      the Discord bot and the public address https://nc-sovereign.pages.dev),
//      then the passphrase (and, on the host, the bot token).
//   2. Downloads the app's code from GitHub (no Git needed) into
//      %LOCALAPPDATA%\Sovereign -- or uses the folder it sits in when that is
//      already a copy of the app (it has install.bat).
//   3. Downloads Node.js (a private copy in <folder>\node, checked against the
//      official SHA-256) unless the PC already has Node 22+.
//   4. Installs packages, saves and checks the settings
//      (scripts\setup-env.js --gui), on the host sets up the public address
//      (scripts\setup-domain.js, signs in to Cloudflare in the browser), then
//      starts it in the background with shortcuts (scripts\finish-install.ps1).
// Running it again updates the code and keeps the settings (.env files).
// The terminal way still works: install.bat. Rebuild with installer\build.bat.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.IO;
using System.IO.Compression;
using System.Net;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;

static class Program
{
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();

    [STAThread]
    static int Main()
    {
        try { SetProcessDPIAware(); } catch { }
        ServicePointManager.SecurityProtocol = SecurityProtocolType.Tls12;
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        var form = new SetupForm();
        Application.Run(form);
        return form.ExitCode;
    }
}

static class Theme
{
    public static readonly Color Bg = Color.FromArgb(0x0a, 0x0f, 0x1a);
    public static readonly Color Surface = Color.FromArgb(0x11, 0x18, 0x27);
    public static readonly Color Surface2 = Color.FromArgb(0x1a, 0x23, 0x33);
    public static readonly Color Border = Color.FromArgb(0x33, 0x41, 0x55);
    public static readonly Color Text = Color.FromArgb(0xf1, 0xf5, 0xf9);
    public static readonly Color Text2 = Color.FromArgb(0x94, 0xa3, 0xb8);
    public static readonly Color Muted = Color.FromArgb(0x64, 0x74, 0x8b);
    public static readonly Color Green = Color.FromArgb(0x22, 0xc5, 0x5e);
    public static readonly Color GreenDark = Color.FromArgb(0x16, 0xa3, 0x4a);
    public static readonly Color Gold = Color.FromArgb(0xf2, 0xa9, 0x3c);
    public static readonly Color Red = Color.FromArgb(0xef, 0x44, 0x44);
    public static readonly Font Body = new Font("Segoe UI", 10f);
    public static readonly Font Small = new Font("Segoe UI", 9f);
    public static readonly Font Bold = new Font("Segoe UI Semibold", 10.5f);
    public static readonly Font Heading = new Font("Segoe UI Semibold", 13f);
    public static readonly Font Title = new Font("Georgia", 20f, FontStyle.Bold);
    public static readonly Font Mono = new Font("Consolas", 9f);
    public static readonly Font Glyph = new Font("Segoe UI Symbol", 11f);
}

// A selectable option card (Member PC / Host PC).
class Card : Panel
{
    public bool Selected;
    readonly Label title, desc;
    public event EventHandler Picked;

    public Card(string titleText, string descText)
    {
        BackColor = Theme.Surface;
        Cursor = Cursors.Hand;
        DoubleBuffered = true;
        title = new Label { Text = titleText, Font = Theme.Bold, ForeColor = Theme.Text, AutoSize = false, Location = new Point(44, 14), Size = new Size(560, 24), BackColor = Color.Transparent };
        desc = new Label { Text = descText, Font = Theme.Small, ForeColor = Theme.Text2, AutoSize = false, Location = new Point(44, 40), Size = new Size(560, 40), BackColor = Color.Transparent };
        Controls.Add(title);
        Controls.Add(desc);
        foreach (Control c in new Control[] { this, title, desc }) c.Click += (s, e) => { if (Picked != null) Picked(this, EventArgs.Empty); };
    }

    protected override void OnPaint(PaintEventArgs e)
    {
        base.OnPaint(e);
        var g = e.Graphics;
        g.SmoothingMode = SmoothingMode.AntiAlias;
        using (var pen = new Pen(Selected ? Theme.Gold : Theme.Border, Selected ? 2f : 1f))
            g.DrawRectangle(pen, 1, 1, Width - 3, Height - 3);
        // Radio dot.
        var r = new Rectangle(16, 17, 16, 16);
        using (var pen = new Pen(Selected ? Theme.Gold : Theme.Muted, 2f)) g.DrawEllipse(pen, r);
        if (Selected) using (var b = new SolidBrush(Theme.Gold)) g.FillEllipse(b, 20, 21, 8, 8);
    }
}

class SetupForm : Form
{
    public int ExitCode = 1;

    const string NodeVersion = "v24.13.1";
    const string NodeZip = "node-v24.13.1-win-x64.zip";
    const string NodeSha256 = "fba577c4bb87df04d54dd87bbdaa5a2272f1f99a2acbf9152e1a91b8b5f0b279";
    const string LatestShaUrl = "https://api.github.com/repos/jorsen/sovereign/commits/main";
    const string CodeZipUrl = "https://codeload.github.com/jorsen/sovereign/zip/";
    const string LocalSite = "http://localhost:3001";
    const string PublicSite = "https://nc-sovereign.pages.dev";
    const string PortalUrl = "https://discord.com/developers/applications";

    // Never overwritten by an update: settings, packages, logs, Node itself.
    static readonly string[] Keep = { ".env", @"discord-bot\.env", "node_modules", @"discord-bot\node_modules", "logs", "node", "tools", ".git", ".version" };

    readonly string dir;
    readonly bool inCheckout;
    bool hadDatabase, hadToken;

    // Layout pieces.
    Label subtitle;
    Panel body;
    Button backBtn, nextBtn, cancelBtn;
    int page;

    // Page 1.
    Card memberCard, hostCard;
    bool host;

    // Page 2.
    TextBox passBox, urlBox, tokenBox;
    bool useUrl, changeDatabase;

    // Page 3.
    readonly List<Step> steps = new List<Step>();
    Label stepNow, errorLabel;
    ProgressBar bar;
    TextBox logBox;
    LinkLabel detailsLink;
    bool running, failed;
    int resumeAt;

    class Step
    {
        public string Name;
        public Action Run;
        public Label Glyph, Text;
        public bool Done;
    }

    public SetupForm()
    {
        string here = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');
        inCheckout = File.Exists(Path.Combine(here, "install.bat")) && Directory.Exists(Path.Combine(here, "lib"));
        string appData = Environment.GetEnvironmentVariable("LOCALAPPDATA");
        if (string.IsNullOrEmpty(appData)) appData = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        dir = inCheckout ? here : Path.Combine(appData, "Sovereign");
        hadDatabase = Regex.IsMatch(ReadText(Path.Combine(dir, ".env")), @"(?m)^DATABASE_URL=postgres");
        hadToken = Regex.IsMatch(ReadText(Path.Combine(dir, @"discord-bot\.env")), @"(?m)^DISCORD_TOKEN=\S");
        host = hadToken;

        SuspendLayout();
        AutoScaleDimensions = new SizeF(96f, 96f);
        AutoScaleMode = AutoScaleMode.Dpi;
        Text = "Sovereign setup";
        ClientSize = new Size(720, 580);
        FormBorderStyle = FormBorderStyle.FixedSingle;
        MaximizeBox = false;
        StartPosition = FormStartPosition.CenterScreen;
        BackColor = Theme.Bg;
        ForeColor = Theme.Text;
        Font = Theme.Body;
        try { Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { }

        // Header.
        var header = new Panel { Location = new Point(0, 0), Size = new Size(720, 92), BackColor = Theme.Surface };
        var logo = new PictureBox { Location = new Point(28, 22), Size = new Size(48, 48), SizeMode = PictureBoxSizeMode.Zoom, BackColor = Color.Transparent };
        try { logo.Image = new Icon(Icon, 48, 48).ToBitmap(); } catch { }
        header.Controls.Add(logo);
        header.Controls.Add(new Label { Text = "Sovereign", Font = Theme.Title, ForeColor = Theme.Gold, AutoSize = true, Location = new Point(88, 16), BackColor = Color.Transparent });
        subtitle = new Label { Font = Theme.Small, ForeColor = Theme.Text2, AutoSize = false, Size = new Size(600, 20), Location = new Point(91, 56), BackColor = Color.Transparent };
        header.Controls.Add(subtitle);
        header.Controls.Add(new Panel { Location = new Point(0, 91), Size = new Size(720, 1), BackColor = Theme.Border });
        Controls.Add(header);

        body = new Panel { Location = new Point(0, 92), Size = new Size(720, 420), BackColor = Theme.Bg };
        Controls.Add(body);

        // Footer.
        Controls.Add(new Panel { Location = new Point(0, 512), Size = new Size(720, 1), BackColor = Theme.Border });
        cancelBtn = MakeButton("Cancel", false, new Point(28, 530));
        backBtn = MakeButton("Back", false, new Point(452, 530));
        nextBtn = MakeButton("Next", true, new Point(580, 530));
        cancelBtn.Click += (s, e) => Close();
        backBtn.Click += (s, e) => OnBack();
        nextBtn.Click += (s, e) => OnNext();
        Controls.AddRange(new Control[] { cancelBtn, backBtn, nextBtn });
        AcceptButton = nextBtn;

        ResumeLayout(false);
        PerformLayout();
        ShowPage(0);
    }

    protected override void OnFormClosing(FormClosingEventArgs e)
    {
        if (running && MessageBox.Show(this, "Setup is still running. Stop it and close?", "Sovereign setup", MessageBoxButtons.YesNo, MessageBoxIcon.Warning) != DialogResult.Yes)
            e.Cancel = true;
        base.OnFormClosing(e);
    }

    static string ReadText(string file)
    {
        try { return File.Exists(file) ? File.ReadAllText(file) : ""; } catch { return ""; }
    }

    static Button MakeButton(string text, bool primary, Point at)
    {
        var b = new Button
        {
            Text = text, Location = at, Size = new Size(112, 36), FlatStyle = FlatStyle.Flat, Cursor = Cursors.Hand,
            Font = Theme.Bold, BackColor = primary ? Theme.Green : Theme.Surface2, ForeColor = primary ? Theme.Bg : Theme.Text,
        };
        b.FlatAppearance.BorderColor = primary ? Theme.Green : Theme.Border;
        b.FlatAppearance.MouseOverBackColor = primary ? Theme.GreenDark : Theme.Border;
        return b;
    }

    Label AddLabel(string text, Font font, Color color, int x, int y, int w, int h)
    {
        var l = new Label { Text = text, Font = font, ForeColor = color, AutoSize = false, Location = new Point(x, y), Size = new Size(w, h), BackColor = Color.Transparent };
        body.Controls.Add(l);
        return l;
    }

    LinkLabel AddLink(string text, int x, int y, Action onClick)
    {
        var l = new LinkLabel { Text = text, Font = Theme.Small, AutoSize = true, Location = new Point(x, y), LinkColor = Theme.Gold, ActiveLinkColor = Theme.Text, VisitedLinkColor = Theme.Gold, BackColor = Color.Transparent };
        l.LinkClicked += (s, e) => onClick();
        body.Controls.Add(l);
        return l;
    }

    TextBox AddBox(int x, int y, int w, bool secret)
    {
        var t = new TextBox { Location = new Point(x, y), Width = w, Font = new Font("Segoe UI", 11f), BackColor = Theme.Surface2, ForeColor = Theme.Text, BorderStyle = BorderStyle.FixedSingle, UseSystemPasswordChar = secret };
        body.Controls.Add(t);
        return t;
    }

    Panel AddNote(string text, Color accent, int y, int h)
    {
        var p = new Panel { Location = new Point(28, y), Size = new Size(664, h), BackColor = Theme.Surface };
        p.Controls.Add(new Panel { Location = new Point(0, 0), Size = new Size(3, h), BackColor = accent });
        p.Controls.Add(new Label { Text = text, Font = Theme.Small, ForeColor = Theme.Text2, AutoSize = false, Location = new Point(14, 8), Size = new Size(640, h - 14), BackColor = Color.Transparent });
        body.Controls.Add(p);
        return p;
    }

    static void Open(string url)
    {
        try { Process.Start(new ProcessStartInfo(url) { UseShellExecute = true }); } catch { }
    }

    // ---------- Pages ----------

    void ShowPage(int n)
    {
        page = n;
        body.SuspendLayout();
        foreach (Control c in body.Controls) c.Dispose();
        body.Controls.Clear();
        backBtn.Visible = n == 1 || (n == 2 && failed);
        nextBtn.Visible = true;
        nextBtn.Enabled = true;
        cancelBtn.Visible = n < 3;
        if (n == 0) PageRole();
        else if (n == 1) PageSettings();
        else if (n == 2) PageInstall();
        else PageDone();
        body.ResumeLayout();
    }

    void PageRole()
    {
        subtitle.Text = "Setup  ·  step 1 of 3: this PC";
        nextBtn.Text = "Next";
        AddLabel("What will this PC do?", Theme.Heading, Theme.Text, 28, 22, 660, 28);
        AddLabel("Folder: " + dir, Theme.Small, Theme.Muted, 28, 52, 660, 20);

        memberCard = new Card("Member PC", "Runs the website on this PC (" + LocalSite + "). Pick this for every PC except the host.") { Location = new Point(28, 86), Size = new Size(664, 86) };
        hostCard = new Card("Host PC", "Also runs the Discord bot and the public address " + PublicSite + " that anyone can open. Only one PC at a time.") { Location = new Point(28, 184), Size = new Size(664, 86) };
        memberCard.Picked += (s, e) => PickRole(false);
        hostCard.Picked += (s, e) => PickRole(true);
        body.Controls.Add(memberCard);
        body.Controls.Add(hostCard);
        PickRole(host);

        if (hadToken)
            AddNote("This PC is the host right now. Choosing Member PC stops the bot and the public address here -- do that when another PC takes over hosting.", Theme.Gold, 290, 52);
        else
            AddNote("Moving hosting to this PC? Run this setup on the old host first and choose Member PC there, or both bots will answer every Discord post twice.", Theme.Border, 290, 52);
    }

    void PickRole(bool isHost)
    {
        host = isHost;
        memberCard.Selected = !isHost;
        hostCard.Selected = isHost;
        memberCard.Invalidate();
        hostCard.Invalidate();
    }

    void PageSettings()
    {
        subtitle.Text = "Setup  ·  step 2 of 3: settings";
        nextBtn.Text = "Install";
        int y = 22;
        AddLabel("Settings", Theme.Heading, Theme.Text, 28, y, 660, 28);
        y += 40;

        AddLabel("Database", Theme.Bold, Theme.Text, 28, y, 300, 24);
        y += 28;
        if (hadDatabase && !changeDatabase)
        {
            AddLabel("✓  Already set on this PC.", Theme.Body, Theme.Green, 28, y, 300, 24);
            AddLink("Change it", 330, y + 2, () => { changeDatabase = true; ShowPage(1); });
            y += 40;
        }
        else if (!useUrl)
        {
            AddLabel("Passphrase for the shared settings (ask the admin):", Theme.Small, Theme.Text2, 28, y, 660, 20);
            passBox = AddBox(28, y + 22, 420, false);
            AddLink("I have the database URL instead", 462, y + 26, () => { useUrl = true; ShowPage(1); });
            y += 70;
        }
        else
        {
            AddLabel("Database URL (postgresql://...):", Theme.Small, Theme.Text2, 28, y, 660, 20);
            urlBox = AddBox(28, y + 22, 520, false);
            AddLink("Use the passphrase", 562, y + 26, () => { useUrl = false; ShowPage(1); });
            y += 70;
        }

        if (host)
        {
            AddLabel("Discord bot token", Theme.Bold, Theme.Text, 28, y, 300, 24);
            y += 28;
            AddLabel(hadToken ? "Already set on this PC -- leave empty to keep it, or paste a new one:" : "Developer Portal -> your app -> Bot -> Reset Token, then copy:", Theme.Small, Theme.Text2, 28, y, 660, 20);
            tokenBox = AddBox(28, y + 22, 520, true);
            var show = new CheckBox { Text = "Show", Font = Theme.Small, ForeColor = Theme.Text2, AutoSize = true, Location = new Point(560, y + 26), BackColor = Color.Transparent };
            show.CheckedChanged += (s, e) => tokenBox.UseSystemPasswordChar = !show.Checked;
            body.Controls.Add(show);
            AddLink("Open the Developer Portal", 28, y + 56, () => Open(PortalUrl));
            y += 90;
            AddNote("Public address: a browser window may open to sign in to Cloudflare (free) -- use the account that owns nc‑sovereign, then press Allow.", Theme.Gold, y, 52);
        }
        else if (hadToken)
        {
            AddNote("Member PC: the bot token is removed from this PC, so the bot and the public address stop here.", Theme.Gold, y, 46);
        }

        var first = passBox ?? urlBox ?? tokenBox;
        if (first != null) BeginInvoke(new Action(() => first.Focus()));
    }

    void PageInstall()
    {
        subtitle.Text = "Setup  ·  step 3 of 3: installing";
        nextBtn.Text = "Retry";
        nextBtn.Visible = failed;
        AddLabel(failed ? "Setup stopped" : "Installing Sovereign...", Theme.Heading, Theme.Text, 28, 22, 660, 28);

        int y = 62;
        foreach (var s in steps)
        {
            s.Glyph = AddLabel(s.Done ? "✓" : "○", Theme.Glyph, s.Done ? Theme.Green : Theme.Muted, 28, y - 2, 26, 24);
            s.Text = AddLabel(s.Name, Theme.Body, s.Done ? Theme.Text2 : Theme.Text, 56, y, 600, 22);
            y += 27;
        }
        y += 6;
        bar = new ProgressBar { Location = new Point(28, y), Size = new Size(664, 8), Style = ProgressBarStyle.Marquee, MarqueeAnimationSpeed = 25 };
        body.Controls.Add(bar);
        stepNow = AddLabel("", Theme.Small, Theme.Text2, 28, y + 14, 664, 20);
        errorLabel = AddLabel("", Theme.Small, Theme.Red, 28, y + 14, 664, 40);
        errorLabel.Visible = false;
        detailsLink = AddLink("Show details", 28, y + 56, () => ToggleDetails());

        var oldLog = logBox != null ? logBox.Text : "";
        logBox = new TextBox
        {
            Multiline = true, ReadOnly = true, ScrollBars = ScrollBars.Vertical, WordWrap = true, Font = Theme.Mono,
            BackColor = Theme.Surface, ForeColor = Theme.Text2, BorderStyle = BorderStyle.None,
            Location = new Point(28, y + 78), Size = new Size(664, Math.Max(60, 410 - (y + 78))), Visible = false, Text = oldLog,
        };
        body.Controls.Add(logBox);
    }

    void ToggleDetails()
    {
        if (logBox.Visible)
        {
            logBox.Visible = false;
            detailsLink.Text = "Show details";
            return;
        }
        // The full log over the whole body area.
        logBox.Location = new Point(28, 50);
        logBox.Size = new Size(664, 356);
        logBox.Visible = true;
        logBox.BringToFront();
        detailsLink.Location = new Point(28, 24);
        detailsLink.Text = "Hide details";
        detailsLink.BringToFront();
        logBox.SelectionStart = logBox.TextLength;
        logBox.ScrollToCaret();
    }

    void PageDone()
    {
        subtitle.Text = "Setup complete";
        nextBtn.Text = "Finish";
        backBtn.Visible = false;
        AddLabel("✓", new Font("Segoe UI Symbol", 30f), Theme.Green, 28, 18, 60, 56);
        AddLabel("Sovereign is installed and running", Theme.Heading, Theme.Text, 84, 30, 600, 28);
        AddLabel("It runs in the background and starts with Windows by itself.", Theme.Small, Theme.Text2, 86, 60, 600, 20);

        int y = 108;
        AddLabel("On this PC", Theme.Bold, Theme.Text, 28, y, 200, 24);
        AddLink(LocalSite, 220, y + 3, () => Open(LocalSite));
        y += 34;
        if (host)
        {
            AddLabel("Public address", Theme.Bold, Theme.Text, 28, y, 200, 24);
            AddLink(PublicSite, 220, y + 3, () => Open(PublicSite));
            AddLabel("Works from any phone or network while this PC is on (give it a minute to connect).", Theme.Small, Theme.Text2, 220, y + 24, 470, 36);
            y += 70;
            AddLabel("Discord bot", Theme.Bold, Theme.Text, 28, y, 200, 24);
            AddLabel("Running on this PC.", Theme.Body, Theme.Text2, 220, y, 470, 24);
            y += 34;
        }
        AddLabel("Shortcut", Theme.Bold, Theme.Text, 28, y, 200, 24);
        AddLabel("\"Sovereign\" on the desktop opens it.", Theme.Body, Theme.Text2, 220, y, 470, 24);
        y += 34;
        AddLabel("Folder", Theme.Bold, Theme.Text, 28, y, 200, 24);
        AddLink(dir, 220, y + 3, () => Open(dir));
        y += 50;
        var openBtn = MakeButton("Open website", false, new Point(28, y));
        openBtn.Width = 150;
        openBtn.Click += (s, e) => Open(host ? PublicSite : LocalSite);
        body.Controls.Add(openBtn);
        AddLabel("To stop it: stop-all.bat in the folder.  To remove it: uninstall.bat.", Theme.Small, Theme.Muted, 28, 380, 664, 20);
    }

    void OnBack()
    {
        if (page == 1) ShowPage(0);
        else if (page == 2 && failed && !running) { failed = false; ShowPage(1); }
    }

    void OnNext()
    {
        if (page == 0) { ShowPage(1); return; }
        if (page == 1)
        {
            if (!(hadDatabase && !changeDatabase))
            {
                if (!useUrl && passBox.Text.Trim().Length == 0) { Warn("Enter the passphrase (ask the admin), or use the database URL."); return; }
                if (useUrl && !Regex.IsMatch(urlBox.Text.Trim(), @"^postgres(ql)?://\S+$")) { Warn("The database URL should start with postgresql://"); return; }
            }
            if (host)
            {
                string t = tokenBox.Text.Trim();
                if (t.Length == 0 && !hadToken) { Warn("The host PC needs the Discord bot token."); return; }
                if (t.Length > 0 && !Regex.IsMatch(t, @"^[\w-]+\.[\w-]+\.[\w-]+$")) { Warn("That isn't a bot token. It's about 70 characters with two dots (Bot -> Reset Token), not the Client Secret."); return; }
            }
            settingsEnv = new Dictionary<string, string>
            {
                { "SETUP_ROLE", host ? "host" : "member" },
                { "ENV_PASSPHRASE", passBox != null ? passBox.Text.Trim() : "" },
                { "SETUP_DATABASE_URL", urlBox != null ? urlBox.Text.Trim() : "" },
                { "SETUP_DISCORD_TOKEN", tokenBox != null ? tokenBox.Text.Trim() : "" },
            };
            BuildSteps();
            resumeAt = 0;
            StartInstall();
            return;
        }
        if (page == 2 && failed) { StartInstall(); return; }
        if (page == 3) { ExitCode = 0; Close(); }
    }

    void Warn(string msg)
    {
        MessageBox.Show(this, msg, "Sovereign setup", MessageBoxButtons.OK, MessageBoxIcon.Information);
    }

    // ---------- Install ----------

    Dictionary<string, string> settingsEnv;

    void BuildSteps()
    {
        // Download and Node only once; everything after the settings re-runs.
        var done = new Dictionary<string, bool>();
        foreach (var s in steps) done[s.Name] = s.Done;
        steps.Clear();
        if (!inCheckout) steps.Add(new Step { Name = "Download the app", Run = DownloadCode });
        steps.Add(new Step { Name = "Node.js", Run = EnsureNode });
        steps.Add(new Step { Name = "Website packages", Run = () => RunNode("npm install --no-audit --no-fund", dir, null, "Installing the website's packages failed (internet connection?).") });
        steps.Add(new Step { Name = "Bot packages", Run = () => RunNode("npm install --no-audit --no-fund", Path.Combine(dir, "discord-bot"), null, "Installing the bot's packages failed (internet connection?).") });
        steps.Add(new Step { Name = "Settings and connection check", Run = RunSettings });
        if (host) steps.Add(new Step { Name = "Public address (Cloudflare)", Run = () => RunNode("node scripts\\setup-domain.js", dir, null, "The public address could not be set up -- see the details. Retry, or sign in to Cloudflare when the browser opens.") });
        steps.Add(new Step { Name = "Start Sovereign and add shortcuts", Run = () => RunNode("powershell -NoProfile -ExecutionPolicy Bypass -File scripts\\finish-install.ps1", dir, null, "Could not start it -- run start-all.bat in the folder.") });
        foreach (var s in steps)
        {
            bool d;
            if ((s.Name == "Download the app" || s.Name == "Node.js") && done.TryGetValue(s.Name, out d)) s.Done = d;
        }
    }

    void StartInstall()
    {
        failed = false;
        running = true;
        ShowPage(2);
        nextBtn.Visible = false;
        backBtn.Visible = false;
        cancelBtn.Visible = true;
        var t = new Thread(InstallThread) { IsBackground = true };
        t.Start();
    }

    void InstallThread()
    {
        for (int i = resumeAt; i < steps.Count; i++)
        {
            var s = steps[i];
            if (s.Done) continue;
            Ui(() =>
            {
                s.Glyph.Text = "●";
                s.Glyph.ForeColor = Theme.Gold;
                stepNow.Text = s.Name + "...";
                SetProgress(-1);
            });
            Log("== " + s.Name);
            try
            {
                s.Run();
                s.Done = true;
                Ui(() => { s.Glyph.Text = "✓"; s.Glyph.ForeColor = Theme.Green; s.Text.ForeColor = Theme.Text2; });
            }
            catch (Exception e)
            {
                Log("FAILED: " + e.Message);
                resumeAt = i;
                Ui(() =>
                {
                    running = false;
                    failed = true;
                    s.Glyph.Text = "✗";
                    s.Glyph.ForeColor = Theme.Red;
                    stepNow.Visible = false;
                    bar.Visible = false;
                    errorLabel.Text = e.Message;
                    errorLabel.Visible = true;
                    nextBtn.Text = "Retry";
                    nextBtn.Visible = true;
                    backBtn.Visible = true;
                });
                return;
            }
        }
        Ui(() =>
        {
            running = false;
            Open(host ? PublicSite : LocalSite);
            ShowPage(3);
        });
    }

    void Ui(Action a)
    {
        if (IsDisposed) return;
        try { Invoke(a); } catch (ObjectDisposedException) { } catch (InvalidOperationException) { }
    }

    void SetProgress(int pct)
    {
        if (bar == null) return;
        if (pct < 0) { bar.Style = ProgressBarStyle.Marquee; return; }
        bar.Style = ProgressBarStyle.Continuous;
        bar.Value = Math.Min(100, pct);
    }

    static readonly Regex Ansi = new Regex(@"\x1b\[[0-9;?]*[A-Za-z]");

    void Log(string line)
    {
        line = Ansi.Replace(line ?? "", "");
        Ui(() =>
        {
            if (logBox == null) return;
            logBox.AppendText(line + "\r\n");
        });
    }

    void Status(string text)
    {
        Ui(() => { if (stepNow != null) stepNow.Text = text; });
    }

    // Runs a command with this app's Node first on PATH; output goes to the log.
    // Throws `failMsg` on a non-zero exit. Returns the output.
    string RunNode(string command, string cwd, Dictionary<string, string> env, string failMsg)
    {
        string useNode = Path.Combine(dir, @"scripts\use-node.bat");
        var psi = new ProcessStartInfo(Environment.GetEnvironmentVariable("ComSpec") ?? "cmd.exe", "/d /s /c \"call \"" + useNode + "\" && " + command + "\"")
        {
            WorkingDirectory = cwd, UseShellExecute = false, CreateNoWindow = true,
            RedirectStandardOutput = true, RedirectStandardError = true, RedirectStandardInput = true,
            StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8,
        };
        psi.EnvironmentVariables["NO_COLOR"] = "1";
        psi.EnvironmentVariables["FORCE_COLOR"] = "0";
        psi.EnvironmentVariables["npm_config_update_notifier"] = "false";
        if (env != null) foreach (var kv in env) psi.EnvironmentVariables[kv.Key] = kv.Value;
        var output = new StringBuilder();
        using (var p = new Process { StartInfo = psi })
        {
            DataReceivedEventHandler h = (s, e) =>
            {
                if (e.Data == null) return;
                lock (output) output.AppendLine(e.Data);
                Log(e.Data);
            };
            p.OutputDataReceived += h;
            p.ErrorDataReceived += h;
            p.Start();
            p.StandardInput.Close(); // never wait for typed answers
            p.BeginOutputReadLine();
            p.BeginErrorReadLine();
            p.WaitForExit();
            if (p.ExitCode != 0) throw new Exception(failMsg);
        }
        return output.ToString();
    }

    void RunSettings()
    {
        try
        {
            string output = RunNode("node scripts\\setup-env.js --gui", dir, settingsEnv, "");
            hadDatabase = true;
            hadToken = host;
            foreach (Match m in Regex.Matches(output, @"(?m)^(Database|Discord bot): OK.*$")) Status(m.Value.Trim());
        }
        catch
        {
            // The script explains it in an "ERROR: ..." or "... FAILED -- ..." line.
            string text = logBox != null ? (string)logBox.Invoke(new Func<string>(() => logBox.Text)) : "";
            var errs = new List<string>();
            foreach (Match m in Regex.Matches(text, @"(?m)^(ERROR: (.*)|(Database|Discord bot): FAILED -- (.*))$"))
                errs.Add(m.Groups[2].Success && m.Groups[2].Value.Length > 0 ? m.Groups[2].Value.Trim() : (m.Groups[3].Value + ": " + m.Groups[4].Value.Trim()));
            string msg = errs.Count > 0 ? errs[errs.Count - 1] : "The settings check failed -- see the details.";
            if (msg.Contains("401")) msg = "Discord rejected the bot token (401). Reset it in the Developer Portal (Bot -> Reset Token) and press Back to paste it.";
            throw new Exception(msg.Contains("Back") ? msg : msg + " Press Back to change the settings.");
        }
    }

    void DownloadCode()
    {
        Directory.CreateDirectory(dir);
        string tmp = Path.Combine(Path.GetTempPath(), "sovereign-setup-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tmp);
        try
        {
            string sha;
            using (var wc = new WebClient())
            {
                wc.Headers.Add("User-Agent", "SovereignSetup");
                wc.Headers.Add("Accept", "application/vnd.github.sha");
                sha = wc.DownloadString(LatestShaUrl).Trim();
            }
            Log("Latest version: " + sha);
            string zip = Path.Combine(tmp, "code.zip");
            Download(CodeZipUrl + sha, zip, "Downloading the app");
            Status("Unpacking...");
            string extracted = Path.Combine(tmp, "x");
            ZipFile.ExtractToDirectory(zip, extracted);
            string[] tops = Directory.GetDirectories(extracted); // GitHub wraps it in "sovereign-<sha>"
            if (tops.Length != 1) throw new Exception("The download looks wrong -- try again.");
            CopyTree(tops[0], dir, "");
            File.WriteAllText(Path.Combine(dir, ".version"), sha + "\n");
            Log("App files ready in " + dir + " (" + sha.Substring(0, 7) + "). It updates itself from now on.");
        }
        catch (WebException e)
        {
            throw new Exception("Could not download the app (" + e.Message + "). Check the internet connection and press Retry.");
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

    void EnsureNode()
    {
        string nodeDir = Path.Combine(dir, "node");
        if (File.Exists(Path.Combine(nodeDir, "node.exe"))) { Log("Node.js: already here."); return; }
        int major = SystemNodeMajor();
        if (major >= 22) { Log("Node.js: this PC already has version " + major + "."); return; }
        string tmp = Path.Combine(Path.GetTempPath(), "sovereign-node-" + Guid.NewGuid().ToString("N"));
        Directory.CreateDirectory(tmp);
        try
        {
            string zip = Path.Combine(tmp, NodeZip);
            Download("https://nodejs.org/dist/" + NodeVersion + "/" + NodeZip, zip, "Downloading Node.js " + NodeVersion);
            if (!string.Equals(Sha256(zip), NodeSha256, StringComparison.OrdinalIgnoreCase))
                throw new Exception("The Node.js download was damaged (checksum mismatch) -- press Retry.");
            Status("Unpacking Node.js...");
            string extracted = Path.Combine(tmp, "x");
            ZipFile.ExtractToDirectory(zip, extracted);
            Directory.Move(Directory.GetDirectories(extracted)[0], nodeDir);
            Log("Node.js ready.");
        }
        catch (WebException e)
        {
            throw new Exception("Could not download Node.js (" + e.Message + "). Check the internet connection and press Retry.");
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
                UseShellExecute = false, RedirectStandardOutput = true, RedirectStandardError = true, CreateNoWindow = true,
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

    // Downloads with a progress bar (percent when the size is known).
    void Download(string url, string file, string what)
    {
        Log(what + ": " + url);
        var req = (HttpWebRequest)WebRequest.Create(url);
        req.UserAgent = "SovereignSetup";
        using (var res = (HttpWebResponse)req.GetResponse())
        using (var input = res.GetResponseStream())
        using (var output = File.Create(file))
        {
            long total = res.ContentLength, got = 0;
            var buf = new byte[81920];
            int n, lastPct = -1;
            while ((n = input.Read(buf, 0, buf.Length)) > 0)
            {
                output.Write(buf, 0, n);
                got += n;
                int pct = total > 0 ? (int)(got * 100 / total) : -1;
                if (pct != lastPct)
                {
                    lastPct = pct;
                    string mb = (got / 1048576.0).ToString("0.0") + " MB" + (total > 0 ? " of " + (total / 1048576.0).ToString("0.0") + " MB" : "");
                    Ui(() => { stepNow.Text = what + "... " + mb; SetProgress(pct); });
                }
            }
        }
        Ui(() => SetProgress(-1));
    }

    static string Sha256(string file)
    {
        using (var s = File.OpenRead(file))
        using (var sha = SHA256.Create())
            return BitConverter.ToString(sha.ComputeHash(s)).Replace("-", "").ToLowerInvariant();
    }
}
