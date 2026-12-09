using System;
using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Net.NetworkInformation;
using System.Runtime.InteropServices;
using System.Text;
using System.Windows.Forms;

internal sealed class LocalServerLauncher : Form
{
    private static readonly string[] RequiredFiles = { "license.key", "config.enc", "sysConfig.enc" };
    private readonly string dataFolder = GetDataFolder();
    private readonly NumericUpDown port = new NumericUpDown { Minimum = 1, Maximum = 65535, Value = 3000 };
    private readonly CheckBox lan = new CheckBox { Text = "Allow connections from other computers on the LAN", AutoSize = true };
    private readonly Label status = new Label { AutoSize = true, MaximumSize = new Size(510, 0) };
    private readonly Button start = new Button { Text = "Start server", AutoSize = true };
    private Process server;
    private readonly Timer monitor = new Timer { Interval = 1000 };

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, ExactSpelling = true)]
    private static extern int GetCurrentPackageFamilyName(ref uint length, StringBuilder name);

    private static string GetDataFolder()
    {
        const int insufficientBuffer = 122;
        var local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
        uint length = 0;
        if (GetCurrentPackageFamilyName(ref length, null) == insufficientBuffer)
        {
            var family = new StringBuilder((int)length);
            if (GetCurrentPackageFamilyName(ref length, family) == 0)
                return Path.Combine(local, "Packages", family.ToString(), "LocalState", "ServerData");
        }
        return Path.Combine(local, "Famalth", "LynxLocalServer");
    }

    [STAThread]
    private static void Main()
    {
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        try { Application.Run(new LocalServerLauncher()); }
        catch (Exception error) { MessageBox.Show(error.Message, "Famalth Lynx Local Server"); }
    }

    private LocalServerLauncher()
    {
        Directory.CreateDirectory(dataFolder);
        Text = "Famalth Lynx Local Server";
        ClientSize = new Size(550, 340);
        StartPosition = FormStartPosition.CenterScreen;
        var panel = new FlowLayoutPanel {
            Dock = DockStyle.Fill, FlowDirection = FlowDirection.TopDown,
            WrapContents = false, AutoScroll = true, Padding = new Padding(15)
        };
        Controls.Add(panel);
        panel.Controls.Add(new Label {
            AutoSize = true, MaximumSize = new Size(510, 0),
            Text = "Import the provisioned server configuration. PostgreSQL must already be running and reachable."
        });
        AddButton(panel, "Import server configuration", ImportConfig);
        AddButton(panel, "Choose PostgreSQL bin folder (optional)", ChoosePostgres);
        var portRow = new FlowLayoutPanel { AutoSize = true };
        portRow.Controls.Add(new Label { Text = "API port", AutoSize = true });
        portRow.Controls.Add(port);
        panel.Controls.Add(portRow);
        panel.Controls.Add(lan);
        panel.Controls.Add(start);
        AddButton(panel, "Copy local connection URL", delegate { Clipboard.SetText(ConnectionUrl()); });
        AddButton(panel, "Open server data folder", delegate { Process.Start("explorer.exe", "\"" + dataFolder + "\""); });
        panel.Controls.Add(status);

        int savedPort;
        if (int.TryParse(ReadSetting("server_port.txt"), out savedPort) && savedPort >= 1 && savedPort <= 65535)
            port.Value = savedPort;
        lan.Checked = ReadSetting("lan_enabled.txt") == "true";
        start.Click += delegate { RunAction(StartServer); };
        monitor.Tick += delegate {
            if (server == null || !server.HasExited) return;
            status.Text = "The server exited with code " + server.ExitCode + ". Check the server console or configuration.";
            server.Dispose();
            server = null;
            start.Enabled = true;
            port.Enabled = true;
            lan.Enabled = true;
            monitor.Stop();
        };
        FormClosed += delegate { monitor.Dispose(); if (server != null) server.Dispose(); };
        status.Text = "Use the server URL in Famalth Lynx. For LAN access, allow the chosen port through Windows Firewall.";
    }

    private string ReadSetting(string name)
    {
        var path = Path.Combine(dataFolder, name);
        return File.Exists(path) ? File.ReadAllText(path).Trim() : "";
    }

    private string ConnectionUrl()
    {
        return "http://127.0.0.1:" + port.Value.ToString(CultureInfo.InvariantCulture);
    }

    private void AddButton(Control parent, string caption, Action action)
    {
        var button = new Button { Text = caption, AutoSize = true };
        button.Click += delegate { RunAction(action); };
        parent.Controls.Add(button);
    }

    private void RunAction(Action action)
    {
        try { action(); }
        catch (Exception error) { MessageBox.Show(this, error.Message, Text); }
    }

    private void ImportConfig()
    {
        if (server != null && !server.HasExited)
            throw new InvalidOperationException("Close the server console before importing configuration.");
        using (var dialog = new FolderBrowserDialog { Description = "Select the folder containing license.key, config.enc and sysConfig.enc." })
        {
            if (dialog.ShowDialog(this) != DialogResult.OK) return;
            foreach (var name in RequiredFiles)
                if (!File.Exists(Path.Combine(dialog.SelectedPath, name)))
                    throw new FileNotFoundException("The selected folder is missing " + name + ".");
            foreach (var name in RequiredFiles)
            {
                var destination = Path.Combine(dataFolder, name);
                if (!File.Exists(destination)) File.Copy(Path.Combine(dialog.SelectedPath, name), destination);
            }
            // Preserve the port and PostgreSQL tools from an existing installation when provided.
            foreach (var name in new[] { "server_port.txt", "pg_bin.txt", "client.json" })
            {
                var source = Path.Combine(dialog.SelectedPath, name);
                var destination = Path.Combine(dataFolder, name);
                if (File.Exists(source) && !File.Exists(destination)) File.Copy(source, destination);
            }
            int importedPort;
            if (int.TryParse(ReadSetting("server_port.txt"), out importedPort) && importedPort >= 1 && importedPort <= 65535)
                port.Value = importedPort;
            status.Text = "Configuration imported. Existing server files were kept.";
        }
    }

    private void ChoosePostgres()
    {
        using (var dialog = new FolderBrowserDialog { Description = "Select a PostgreSQL bin folder containing psql.exe." })
        {
            if (dialog.ShowDialog(this) != DialogResult.OK) return;
            if (!File.Exists(Path.Combine(dialog.SelectedPath, "psql.exe")))
                throw new FileNotFoundException("psql.exe was not found in the selected folder.");
            File.WriteAllText(Path.Combine(dataFolder, "pg_bin.txt"), dialog.SelectedPath);
            status.Text = "PostgreSQL tools folder saved.";
        }
    }

    private void StartServer()
    {
        foreach (var name in RequiredFiles)
            if (!File.Exists(Path.Combine(dataFolder, name)))
                throw new FileNotFoundException("Import the provisioned configuration. Missing " + name + ".");

        var selectedPort = (int)port.Value;
        var portNumber = selectedPort.ToString(CultureInfo.InvariantCulture);
        if (IPGlobalProperties.GetIPGlobalProperties().GetActiveTcpListeners().Any(endpoint => endpoint.Port == selectedPort))
            throw new InvalidOperationException("API port " + portNumber +
                " is already in use. Connect to the existing server or choose a different port.");
        File.WriteAllText(Path.Combine(dataFolder, "server_port.txt"), portNumber);
        File.WriteAllText(Path.Combine(dataFolder, "lan_enabled.txt"), lan.Checked ? "true" : "false");
        var info = new ProcessStartInfo {
            FileName = Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "server.exe"),
            WorkingDirectory = dataFolder,
            UseShellExecute = false,
            CreateNoWindow = false
        };
        info.EnvironmentVariables["FAMALTH_SERVER_DATA_DIR"] = dataFolder;
        info.EnvironmentVariables["PORT"] = portNumber;
        info.EnvironmentVariables["HOST"] = lan.Checked ? "0.0.0.0" : "127.0.0.1";
        var pgBin = ReadSetting("pg_bin.txt");
        if (Directory.Exists(pgBin))
        {
            info.EnvironmentVariables["FAMALTH_PG_BIN"] = pgBin;
            info.EnvironmentVariables["PATH"] = pgBin + ";" + info.EnvironmentVariables["PATH"];
        }

        server = Process.Start(info);
        start.Enabled = false;
        port.Enabled = false;
        lan.Enabled = false;
        monitor.Start();
        status.Text = "Starting at " + ConnectionUrl() + ". Leave the server console open. Press Ctrl+C there to stop."
            + (lan.Checked ? " Other terminals can use the server PC's LAN address on port " + portNumber + "." : "");
    }
}
