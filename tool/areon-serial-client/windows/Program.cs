// AREON RS232 串口客户端（Windows 控制台 EXE）
// 直接双击运行：首次输入服务端地址与客户端名称后自动注册；控制台管理串口、连接服务端并采集上报。
// 仅依赖 Windows 自带 .NET Framework 4.x；HTTPS/WSS 校验服务端证书，非回环地址禁止明文。

using System;
using System.Collections;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.IO.Ports;
using System.Linq;
using System.Net.Http;
using System.Net.Http.Headers;
using System.Net.WebSockets;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;

namespace AreonSerialClient
{
    public class SerialParams
    {
        public int baud_rate = 9600;
        public int data_bits = 8;
        public double stop_bits = 1;
        public string parity = "none";
        public string flow_control = "none";
        public int receive_timeout_ms = 200;
        public int write_timeout_ms = 1000;
        public int buffer_limit_bytes = 65536;
        public bool auto_reconnect = true;
        public int reconnect_interval_ms = 5000;
    }

    public class LocalInstance
    {
        public string instance_id = "inst-1";
        public string port_name = "";
        public string label = "";
        public bool enabled = true;
        public SerialParams @params = new SerialParams();
    }

    public class CacheConfig
    {
        public int max_frames = 20000;
        public long max_bytes = 64 * 1024 * 1024;
        public int max_age_hours = 72;
    }

    public class ClientConfig
    {
        public string server_url = "";
        public bool tls_verify = true;
        public string client_no = "";
        public string client_name = "";
        public int heartbeat_sec = 15;
        public List<LocalInstance> local_instances = new List<LocalInstance>();
        public CacheConfig cache = new CacheConfig();
        public bool remote_write_enabled = false;
    }

    public class FrameEvent
    {
        public bool IsError;
        public string Reason;
        public byte[] Data;
    }

    public class FrameSplitter
    {
        private readonly string mode;
        private readonly int maxFrame;
        private byte[] delimiter;
        private bool includeDelimiter;
        private byte[] header;
        private byte[] footer;
        private int lengthOffset;
        private int lengthBytes;
        private string lengthEndian;
        private int fixedLength;
        private readonly List<byte> buf = new List<byte>();
        private const int MaxBufferBytes = 256 * 1024;

        public string Mode { get { return mode; } }
        public int PendingBytes { get { return buf.Count; } }

        public FrameSplitter(Dictionary<string, object> cfg)
        {
            if (cfg == null) cfg = new Dictionary<string, object>();
            mode = J.S(cfg, "mode", "json_stream");
            maxFrame = J.I(cfg, "max_frame_bytes", 4096);
            if (maxFrame <= 0 || maxFrame > MaxBufferBytes) maxFrame = 4096;
            if (mode == "delimiter")
            {
                string hex = J.S(cfg, "delimiter_hex", "");
                string text = J.S(cfg, "delimiter", "\n");
                if (!string.IsNullOrEmpty(hex)) delimiter = HexToBytes(hex);
                else delimiter = Encoding.UTF8.GetBytes(text.Replace("\\r", "\r").Replace("\\n", "\n").Replace("\\t", "\t"));
                if (delimiter == null || delimiter.Length == 0) delimiter = new byte[] { 10 };
                includeDelimiter = J.B(cfg, "include_delimiter", false);
            }
            if (mode == "fixed") fixedLength = J.I(cfg, "length", 0);
            if (mode == "header_footer")
            {
                header = HexToBytes(J.S(cfg, "header_hex", ""));
                footer = HexToBytes(J.S(cfg, "footer_hex", ""));
                if (header == null) header = new byte[0];
                if (footer == null) footer = new byte[0];
            }
            if (mode == "length_field")
            {
                lengthOffset = J.I(cfg, "length_offset", 0);
                lengthBytes = J.I(cfg, "length_bytes", 2);
                if (lengthBytes != 1 && lengthBytes != 2 && lengthBytes != 4) lengthBytes = 2;
                lengthEndian = J.S(cfg, "length_endian", "little");
            }
        }

        public static byte[] HexToBytes(string hex)
        {
            if (string.IsNullOrEmpty(hex)) return new byte[0];
            StringBuilder clean = new StringBuilder();
            foreach (char c in hex) if (!char.IsWhiteSpace(c)) clean.Append(c);
            if (clean.Length % 2 != 0) return null;
            byte[] outBytes = new byte[clean.Length / 2];
            for (int i = 0; i < outBytes.Length; i++)
            {
                byte b;
                if (!byte.TryParse(clean.ToString(i * 2, 2), NumberStyles.HexNumber, CultureInfo.InvariantCulture, out b)) return null;
                outBytes[i] = b;
            }
            return outBytes;
        }

        public List<FrameEvent> Feed(byte[] chunk)
        {
            List<FrameEvent> events = new List<FrameEvent>();
            if (chunk == null || chunk.Length == 0) return events;
            buf.AddRange(chunk);
            if (buf.Count > MaxBufferBytes)
            {
                events.Add(new FrameEvent { IsError = true, Reason = "buffer_exceeded" });
                buf.Clear();
                return events;
            }
            if (mode == "timeout")
            {
                if (buf.Count > maxFrame)
                {
                    events.Add(new FrameEvent { IsError = true, Reason = "frame_too_large" });
                    buf.Clear();
                }
                return events;
            }
            if (mode == "json_stream") DrainJsonStream(events);
            else if (mode == "delimiter") DrainDelimiter(events);
            else if (mode == "fixed") DrainFixed(events);
            else if (mode == "header_footer") DrainHeaderFooter(events);
            else if (mode == "length_field") DrainLengthField(events);
            return events;
        }

        public List<FrameEvent> FlushIdle()
        {
            List<FrameEvent> events = new List<FrameEvent>();
            if (buf.Count == 0) return events;
            if (mode == "timeout")
            {
                byte[] frame = buf.ToArray();
                buf.Clear();
                if (frame.Length > maxFrame) events.Add(new FrameEvent { IsError = true, Reason = "frame_too_large" });
                else events.Add(new FrameEvent { Data = frame });
            }
            else
            {
                events.Add(new FrameEvent { IsError = true, Reason = "incomplete_frame" });
                buf.Clear();
            }
            return events;
        }

        private static int FindSub(List<byte> b, int start, byte[] needle)
        {
            if (needle == null || needle.Length == 0 || b.Count < needle.Length) return -1;
            for (int i = start; i <= b.Count - needle.Length; i++)
            {
                bool ok = true;
                for (int j = 0; j < needle.Length; j++)
                {
                    if (b[i + j] != needle[j]) { ok = false; break; }
                }
                if (ok) return i;
            }
            return -1;
        }

        private void DrainDelimiter(List<FrameEvent> events)
        {
            while (buf.Count > 0)
            {
                int idx = FindSub(buf, 0, delimiter);
                if (idx < 0) break;
                int take = includeDelimiter ? idx + delimiter.Length : idx;
                byte[] frame = buf.GetRange(0, take).ToArray();
                buf.RemoveRange(0, includeDelimiter ? take : take + delimiter.Length);
                if (frame.Length > maxFrame) events.Add(new FrameEvent { IsError = true, Reason = "frame_too_large" });
                else if (frame.Length > 0) events.Add(new FrameEvent { Data = frame });
            }
            if (buf.Count > maxFrame)
            {
                events.Add(new FrameEvent { IsError = true, Reason = "frame_too_large" });
                int keep = Math.Max(delimiter.Length - 1, 0);
                int drop = Math.Max(buf.Count - keep, 0);
                if (drop > 0) buf.RemoveRange(0, drop);
            }
        }

        private void DrainFixed(List<FrameEvent> events)
        {
            if (fixedLength <= 0 || fixedLength > maxFrame)
            {
                events.Add(new FrameEvent { IsError = true, Reason = "invalid_frame_length" });
                buf.Clear();
                return;
            }
            while (buf.Count >= fixedLength)
            {
                byte[] frame = buf.GetRange(0, fixedLength).ToArray();
                buf.RemoveRange(0, fixedLength);
                events.Add(new FrameEvent { Data = frame });
            }
        }

        private void DrainHeaderFooter(List<FrameEvent> events)
        {
            if (header.Length == 0 || footer.Length == 0)
            {
                events.Add(new FrameEvent { IsError = true, Reason = "invalid_frame" });
                buf.Clear();
                return;
            }
            int overlap = Math.Max(header.Length - 1, 0);
            while (buf.Count > 0)
            {
                int start = FindSub(buf, 0, header);
                if (start < 0)
                {
                    if (buf.Count > overlap)
                    {
                        int drop = buf.Count - overlap;
                        events.Add(new FrameEvent { IsError = true, Reason = "noise_discarded" });
                        buf.RemoveRange(0, drop);
                    }
                    break;
                }
                if (start > 0)
                {
                    events.Add(new FrameEvent { IsError = true, Reason = "noise_discarded" });
                    buf.RemoveRange(0, start);
                }
                int rel = FindSub(buf, header.Length, footer);
                if (rel < 0)
                {
                    if (buf.Count > maxFrame + footer.Length)
                    {
                        events.Add(new FrameEvent { IsError = true, Reason = "frame_too_large" });
                        buf.RemoveRange(0, header.Length);
                        continue;
                    }
                    break;
                }
                int total = rel + footer.Length;
                byte[] frame = buf.GetRange(0, total).ToArray();
                buf.RemoveRange(0, total);
                if (frame.Length > maxFrame) events.Add(new FrameEvent { IsError = true, Reason = "frame_too_large" });
                else events.Add(new FrameEvent { Data = frame });
            }
        }

        private void DrainLengthField(List<FrameEvent> events)
        {
            int need = lengthOffset + lengthBytes;
            while (buf.Count >= need)
            {
                int total;
                if (lengthBytes == 1) total = buf[lengthOffset];
                else if (lengthBytes == 2)
                {
                    int b0 = buf[lengthOffset], b1 = buf[lengthOffset + 1];
                    total = lengthEndian == "big" ? ((b0 << 8) | b1) : ((b1 << 8) | b0);
                }
                else
                {
                    int b0 = buf[lengthOffset], b1 = buf[lengthOffset + 1], b2 = buf[lengthOffset + 2], b3 = buf[lengthOffset + 3];
                    uint u = lengthEndian == "big"
                        ? ((uint)b0 << 24) | ((uint)b1 << 16) | ((uint)b2 << 8) | (uint)b3
                        : ((uint)b3 << 24) | ((uint)b2 << 16) | ((uint)b1 << 8) | (uint)b0;
                    total = u > int.MaxValue ? int.MaxValue : (int)u;
                }
                if (total < need || total > maxFrame)
                {
                    events.Add(new FrameEvent { IsError = true, Reason = "invalid_frame" });
                    buf.RemoveRange(0, 1);
                    continue;
                }
                if (buf.Count < total) return;
                byte[] frame = buf.GetRange(0, total).ToArray();
                buf.RemoveRange(0, total);
                events.Add(new FrameEvent { Data = frame });
            }
        }

        private void DrainJsonStream(List<FrameEvent> events)
        {
            while (true)
            {
                while (buf.Count > 0 && (buf[0] == 9 || buf[0] == 10 || buf[0] == 13 || buf[0] == 32)) buf.RemoveRange(0, 1);
                if (buf.Count == 0) return;
                if (buf[0] != (byte)'{' && buf[0] != (byte)'[')
                {
                    int next = -1;
                    for (int i = 0; i < buf.Count; i++)
                    {
                        if (buf[i] == (byte)'{' || buf[i] == (byte)'[') { next = i; break; }
                    }
                    if (next < 0)
                    {
                        events.Add(new FrameEvent { IsError = true, Reason = "invalid_frame" });
                        buf.Clear();
                        return;
                    }
                    events.Add(new FrameEvent { IsError = true, Reason = "noise_discarded" });
                    buf.RemoveRange(0, next);
                    continue;
                }
                int depth = 0;
                bool inStr = false;
                bool esc = false;
                int endIdx = -1;
                for (int i = 0; i < buf.Count; i++)
                {
                    byte b = buf[i];
                    if (inStr)
                    {
                        if (esc) esc = false;
                        else if (b == (byte)'\\') esc = true;
                        else if (b == (byte)'"') inStr = false;
                        continue;
                    }
                    if (b == (byte)'"') { inStr = true; continue; }
                    if (b == (byte)'{' || b == (byte)'[') depth++;
                    else if (b == (byte)'}' || b == (byte)']')
                    {
                        depth--;
                        if (depth == 0) { endIdx = i; break; }
                        if (depth < 0)
                        {
                            events.Add(new FrameEvent { IsError = true, Reason = "invalid_frame" });
                            buf.RemoveRange(0, i + 1);
                            endIdx = -2;
                            break;
                        }
                    }
                }
                if (endIdx == -2) break;
                if (endIdx < 0)
                {
                    if (buf.Count > maxFrame)
                    {
                        events.Add(new FrameEvent { IsError = true, Reason = "frame_too_large" });
                        buf.Clear();
                    }
                    return;
                }
                byte[] frame = buf.GetRange(0, endIdx + 1).ToArray();
                buf.RemoveRange(0, endIdx + 1);
                if (frame.Length > maxFrame) events.Add(new FrameEvent { IsError = true, Reason = "frame_too_large" });
                else events.Add(new FrameEvent { Data = frame });
            }
        }
    }

    public class ServerInstance
    {
        public string instance_id = "";
        public string port_name = "";
        public string device_no = "";
        public string protocol_type = "";
        public bool enabled;
        public bool ingest_ready;
        public SerialParams params_spec;
        public string parser_key = "";
        public string parser_format = "";
        public Dictionary<string, object> frame_spec = new Dictionary<string, object>();
        public string data_format { get { return protocol_type == "binary" ? "hex" : (protocol_type == "json" ? "json" : "text"); } }
    }

    public static class J
    {
        private static readonly JavaScriptSerializer Ser = new JavaScriptSerializer { MaxJsonLength = int.MaxValue };

        public static string ToJson(object obj) { return Ser.Serialize(obj); }
        public static object Parse(string text) { return Ser.DeserializeObject(text); }
        public static string S(Dictionary<string, object> d, string key, string def)
        {
            if (d == null || !d.ContainsKey(key) || d[key] == null) return def;
            return Convert.ToString(d[key], CultureInfo.InvariantCulture);
        }
        public static int I(Dictionary<string, object> d, string key, int def)
        {
            if (d == null || !d.ContainsKey(key) || d[key] == null) return def;
            try { return Convert.ToInt32(d[key], CultureInfo.InvariantCulture); } catch { return def; }
        }
        public static double D(Dictionary<string, object> d, string key, double def)
        {
            if (d == null || !d.ContainsKey(key) || d[key] == null) return def;
            try { return Convert.ToDouble(d[key], CultureInfo.InvariantCulture); } catch { return def; }
        }
        public static bool B(Dictionary<string, object> d, string key, bool def)
        {
            if (d == null || !d.ContainsKey(key) || d[key] == null) return def;
            if (d[key] is bool) return (bool)d[key];
            string s = Convert.ToString(d[key], CultureInfo.InvariantCulture).ToLowerInvariant();
            return s == "1" || s == "true" || s == "yes";
        }
        public static Dictionary<string, object> Obj(Dictionary<string, object> d, string key)
        {
            if (d == null || !d.ContainsKey(key) || d[key] == null) return null;
            return d[key] as Dictionary<string, object>;
        }
        public static List<object> Arr(Dictionary<string, object> d, string key)
        {
            List<object> list = new List<object>();
            if (d == null || !d.ContainsKey(key) || d[key] == null) return list;
            IEnumerable en = d[key] as IEnumerable;
            if (en == null || d[key] is string) return list;
            foreach (object o in en) list.Add(o);
            return list;
        }
    }

    public class ConfigStore
    {
        public readonly string Dir;
        public readonly string ConfigPath;
        public readonly string TokenPath;

        public ConfigStore(string dir)
        {
            Dir = dir;
            ConfigPath = Path.Combine(dir, "config.json");
            TokenPath = Path.Combine(dir, "credential.token");
            Directory.CreateDirectory(dir);
        }

        public ClientConfig Load()
        {
            if (!File.Exists(ConfigPath)) return new ClientConfig();
            try
            {
                ClientConfig cfg = new JavaScriptSerializer { MaxJsonLength = int.MaxValue }
                    .Deserialize<ClientConfig>(File.ReadAllText(ConfigPath, Encoding.UTF8));
                if (cfg == null) return new ClientConfig();
                if (cfg.local_instances == null) cfg.local_instances = new List<LocalInstance>();
                if (cfg.cache == null) cfg.cache = new CacheConfig();
                foreach (LocalInstance li in cfg.local_instances) if (li.@params == null) li.@params = new SerialParams();
                return cfg;
            }
            catch
            {
                return new ClientConfig();
            }
        }

        public void Save(ClientConfig cfg)
        {
            Directory.CreateDirectory(Dir);
            string tmp = ConfigPath + ".tmp";
            File.WriteAllText(tmp, J.ToJson(cfg), new UTF8Encoding(false));
            File.Copy(tmp, ConfigPath, true);
            File.Delete(tmp);
        }

        public string LoadToken()
        {
            if (!File.Exists(TokenPath)) return "";
            try { return File.ReadAllText(TokenPath, Encoding.UTF8).Trim(); } catch { return ""; }
        }

        public void SaveToken(string token)
        {
            Directory.CreateDirectory(Dir);
            File.WriteAllText(TokenPath, token, new UTF8Encoding(false));
        }
    }

    public class SerialRunner
    {
        public readonly string InstanceId;
        public readonly LocalInstance Local;
        public readonly ServerInstance Binding;
        public volatile string Status = "stopped";
        public volatile string LastError = "";
        public long FramesReceived;
        public long BytesReceived;
        public long Reconnects;
        public string ConnectedAt = "";
        public string LastDataAt = "";
        private readonly Action<string, string> onStatus;
        private readonly Action<SerialRunner, byte[]> onFrame;
        private readonly Action<SerialRunner, string> onLog;
        private readonly Thread thread;
        private volatile bool stop;
        private SerialPort port;

        public SerialRunner(string instanceId, LocalInstance local, ServerInstance binding,
            Action<string, string> onStatus, Action<SerialRunner, byte[]> onFrame, Action<SerialRunner, string> onLog)
        {
            InstanceId = instanceId;
            Local = local;
            Binding = binding;
            this.onStatus = onStatus;
            this.onFrame = onFrame;
            this.onLog = onLog;
            thread = new Thread(Run) { IsBackground = true, Name = "serial-" + instanceId };
        }

        public void Start() { thread.Start(); }

        public void Stop()
        {
            stop = true;
            SerialPort p = port;
            if (p != null)
            {
                try { if (p.IsOpen) p.Close(); } catch { }
            }
            if (thread.IsAlive) thread.Join(1500);
        }

        private void SetStatus(string status, string error)
        {
            Status = status;
            LastError = error ?? "";
            if (onStatus != null) onStatus(InstanceId, status + "|" + LastError);
        }

        private static string ClassifyError(string message)
        {
            string s = (message ?? "").ToLowerInvariant();
            if (s.Contains("access") && s.Contains("denied")) return "port_busy";
            if (s.Contains("拒绝访问") || s.Contains("占用") || s.Contains("正在使用")) return "port_busy";
            if (s.Contains("does not exist") || s.Contains("找不到") || s.Contains("不存在")) return "port_missing";
            if (s.Contains("拒绝") || s.Contains("无法访问")) return "port_busy";
            return "disconnected";
        }

        private static Parity ParseParity(string s)
        {
            switch ((s ?? "none").ToLowerInvariant())
            {
                case "even": return Parity.Even;
                case "odd": return Parity.Odd;
                case "mark": return Parity.Mark;
                case "space": return Parity.Space;
                default: return Parity.None;
            }
        }

        private static StopBits ParseStopBits(double v)
        {
            if (Math.Abs(v - 1.5) < 0.01) return StopBits.OnePointFive;
            if (Math.Abs(v - 2.0) < 0.01) return StopBits.Two;
            return StopBits.One;
        }

        private static Handshake ParseFlow(string s)
        {
            switch ((s ?? "none").ToLowerInvariant())
            {
                case "hardware":
                case "rts_cts":
                    return Handshake.RequestToSend;
                case "software":
                case "xon_xoff":
                    return Handshake.XOnXOff;
                default:
                    return Handshake.None;
            }
        }

        private void Run()
        {
            SerialParams p = Local.@params ?? new SerialParams();
            int backoff = Math.Max(p.reconnect_interval_ms, 500);
            while (!stop)
            {
                SerialPort sp = null;
                try
                {
                    sp = new SerialPort(Local.port_name.Trim(), p.baud_rate, ParseParity(p.parity), p.data_bits, ParseStopBits(p.stop_bits));
                    sp.Handshake = ParseFlow(p.flow_control);
                    sp.ReadTimeout = Math.Max(p.receive_timeout_ms, 10);
                    sp.WriteTimeout = Math.Max(p.write_timeout_ms, 10);
                    sp.Open();
                    port = sp;
                    ConnectedAt = DateTime.UtcNow.ToString("yyyy-MM-ddTHH:mm:ss.fffZ");
                    SetStatus("connected", "");
                    if (onLog != null) onLog(this, "串口已打开 " + Local.port_name + " @ " + p.baud_rate);
                    backoff = Math.Max(p.reconnect_interval_ms, 500);
                    FrameSplitter framer = new FrameSplitter(Binding.frame_spec);
                    byte[] rb = new byte[4096];
                    while (!stop)
                    {
                        int n;
                        try { n = sp.Read(rb, 0, rb.Length); }
                        catch (TimeoutException)
                        {
                            if (framer.Mode == "timeout" && framer.PendingBytes > 0)
                            {
                                HandleEvents(framer.FlushIdle());
                            }
                            continue;
                        }
                        if (n <= 0) continue;
                        byte[] chunk = new byte[n];
                        Array.Copy(rb, chunk, n);
                        BytesReceived += n;
                        List<FrameEvent> evs = framer.Feed(chunk);
                        HandleEvents(evs);
                    }
                }
                catch (Exception ex)
                {
                    if (!stop)
                    {
                        string msg = ex.Message ?? ex.GetType().Name;
                        SetStatus(ClassifyError(msg), msg);
                        if (onLog != null) onLog(this, "串口异常 " + Local.port_name + ": " + msg);
                    }
                }
                finally
                {
                    try { if (sp != null) { if (sp.IsOpen) sp.Close(); sp.Dispose(); } } catch { }
                    port = null;
                }
                if (stop || !p.auto_reconnect) break;
                Reconnects++;
                SetStatus("reconnecting", LastError);
                SleepStop(backoff);
                backoff = Math.Min(backoff * 2, 60000);
            }
            if (!stop) SetStatus("stopped", "");
        }

        private void HandleEvents(List<FrameEvent> events)
        {
            foreach (FrameEvent e in events)
            {
                if (e.IsError) continue;
                if (e.Data == null || e.Data.Length == 0) continue;
                FramesReceived++;
                LastDataAt = DateTime.UtcNow.ToString("yyyy-MM-ddTHH:mm:ss.fffZ");
                if (onFrame != null) onFrame(this, e.Data);
            }
        }

        private void SleepStop(int ms)
        {
            int left = ms;
            while (left > 0 && !stop)
            {
                int step = Math.Min(left, 200);
                Thread.Sleep(step);
                left -= step;
            }
        }
    }

    public class CachedFrame
    {
        public string sequence_id = "";
        public string instance_id = "";
        public string device_no = "";
        public string protocol_type = "";
        public string data_format = "";
        public string raw_data = "";
        public string collection_timestamp = "";
        public string client_timestamp = "";
        public string serial_port = "";
        public long created_at_ms;
    }

    public class FrameCache
    {
        private readonly string dir;
        private readonly int maxFrames = 20000;
        private readonly long maxBytes = 64 * 1024 * 1024;
        private readonly int maxAgeHours = 72;
        private readonly object gate = new object();
        private readonly List<CachedFrame> items = new List<CachedFrame>();

        public FrameCache(string dir, CacheConfig cfg)
        {
            this.dir = dir;
            if (cfg != null)
            {
                maxFrames = cfg.max_frames > 0 ? cfg.max_frames : maxFrames;
                maxBytes = cfg.max_bytes > 0 ? cfg.max_bytes : maxBytes;
                maxAgeHours = cfg.max_age_hours > 0 ? cfg.max_age_hours : maxAgeHours;
            }
            Directory.CreateDirectory(dir);
            LoadExisting();
        }

        private static string SafeName(string s)
        {
            StringBuilder b = new StringBuilder();
            foreach (char c in (s ?? "")) b.Append(char.IsLetterOrDigit(c) || c == '-' || c == '_' || c == '.' ? c : '_');
            return b.Length > 0 ? b.ToString() : "frame";
        }

        private string PathOf(string seq) { return Path.Combine(dir, SafeName(seq) + ".json"); }

        private void LoadExisting()
        {
            try
            {
                long now = NowMs();
                foreach (string file in Directory.GetFiles(dir, "*.json"))
                {
                    try
                    {
                        CachedFrame f = new JavaScriptSerializer { MaxJsonLength = int.MaxValue }
                            .Deserialize<CachedFrame>(File.ReadAllText(file, Encoding.UTF8));
                        if (f == null) { File.Delete(file); continue; }
                        if (maxAgeHours > 0 && now - f.created_at_ms > maxAgeHours * 3600L * 1000L) { File.Delete(file); continue; }
                        items.Add(f);
                    }
                    catch { try { File.Delete(file); } catch { } }
                }
            }
            catch { }
        }

        public static long NowMs() { return (long)(DateTime.UtcNow - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds; }

        public void Add(CachedFrame f)
        {
            lock (gate)
            {
                Prune();
                if (items.Count >= maxFrames) items.RemoveAt(0);
                items.Add(f);
            }
            TryWrite(f);
        }

        public void Remove(string seq)
        {
            lock (gate)
            {
                for (int i = 0; i < items.Count; i++)
                {
                    if (items[i].sequence_id == seq) { items.RemoveAt(i); break; }
                }
            }
            try { string p = PathOf(seq); if (File.Exists(p)) File.Delete(p); } catch { }
        }

        public List<CachedFrame> Snapshot()
        {
            lock (gate) return new List<CachedFrame>(items);
        }

        public int Count { get { lock (gate) return items.Count; } }

        private void Prune()
        {
            long now = NowMs();
            if (maxAgeHours > 0)
            {
                for (int i = items.Count - 1; i >= 0; i--)
                {
                    if (now - items[i].created_at_ms > maxAgeHours * 3600L * 1000L)
                    {
                        try { string p = PathOf(items[i].sequence_id); if (File.Exists(p)) File.Delete(p); } catch { }
                        items.RemoveAt(i);
                    }
                }
            }
        }

        private void TryWrite(CachedFrame f)
        {
            try
            {
                string p = PathOf(f.sequence_id);
                File.WriteAllText(p, J.ToJson(f), new UTF8Encoding(false));
            }
            catch { }
        }
    }

    public class ClientRuntime
    {
        public readonly ConfigStore Store;
        public ClientConfig Config;
        public string Token;
        private readonly CancellationTokenSource cts = new CancellationTokenSource();
        private ClientWebSocket ws;
        private readonly SemaphoreSlim sendLock = new SemaphoreSlim(1, 1);
        private readonly ConcurrentDictionary<string, TaskCompletionSource<string>> pendingAcks =
            new ConcurrentDictionary<string, TaskCompletionSource<string>>();
        private readonly ConcurrentDictionary<string, bool> inFlight = new ConcurrentDictionary<string, bool>();
        private readonly object configGate = new object();
        private Dictionary<string, ServerInstance> bindings = new Dictionary<string, ServerInstance>();
        private readonly object runnerGate = new object();
        private readonly Dictionary<string, SerialRunner> runners = new Dictionary<string, SerialRunner>();
        private readonly Dictionary<string, string> runnerKeys = new Dictionary<string, string>();
        private readonly FrameCache cache;
        public volatile bool Connected;
        public volatile string WsStatus = "starting";
        public volatile string LastError = "";
        public string ConfigVersion = "";
        private int heartbeatSec = 15;
        private Task connTask;
        private Task statusTask;
        private Task sendTask;
        private Task pingTask;
        private readonly Action<string> log;

        public ClientRuntime(ConfigStore store, ClientConfig cfg, string token, Action<string> logger)
        {
            Store = store;
            Config = cfg;
            Token = token;
            log = logger;
            cache = new FrameCache(Path.Combine(store.Dir, "queue"), cfg.cache);
        }

        public void Start()
        {
            connTask = Task.Run((Func<Task>)ConnectionLoop);
            statusTask = Task.Run((Func<Task>)StatusLoop);
            sendTask = Task.Run((Func<Task>)SenderLoop);
            SyncSerialRunners();
        }

        public void Stop()
        {
            try { cts.Cancel(); } catch { }
            lock (runnerGate)
            {
                foreach (SerialRunner r in runners.Values) r.Stop();
                runners.Clear();
                runnerKeys.Clear();
            }
            try { if (ws != null) ws.Abort(); } catch { }
        }

        private static bool IsLoopback(string host)
        {
            return host == "127.0.0.1" || host == "localhost" || host == "::1";
        }

        private static string BuildWsUrl(string serverUrl)
        {
            Uri u = new Uri(serverUrl);
            bool loop = IsLoopback(u.Host);
            if (u.Scheme == "https") return "wss://" + u.Authority + u.AbsolutePath.TrimEnd('/') + "/device/serial/ws";
            if (u.Scheme == "http" && loop) return "ws://" + u.Authority + u.AbsolutePath.TrimEnd('/') + "/device/serial/ws";
            throw new Exception("非回环地址必须使用 https");
        }

        private async Task ConnectionLoop()
        {
            int backoff = 1000;
            while (!cts.IsCancellationRequested)
            {
                if (string.IsNullOrEmpty(Config.client_no) || string.IsNullOrEmpty(Token))
                {
                    WsStatus = "unregistered";
                    await Task.Delay(3000, cts.Token).ContinueWith(t => { });
                    continue;
                }
                try
                {
                    string wsUrl = BuildWsUrl(Config.server_url);
                    ClientWebSocket sock = new ClientWebSocket();
                    ws = sock;
                    using (CancellationTokenSource to = CancellationTokenSource.CreateLinkedTokenSource(cts.Token))
                    {
                        to.CancelAfter(10000);
                        await sock.ConnectAsync(new Uri(wsUrl), to.Token);
                    }
                    Dictionary<string, object> auth = new Dictionary<string, object>();
                    auth["type"] = "auth";
                    auth["client_no"] = Config.client_no;
                    auth["token"] = Token;
                    auth["client_version"] = "1.0.0";
                    auth["os"] = "windows";
                    auth["hostname"] = Environment.MachineName;
                    await SendTextAsync(J.ToJson(auth));
                    Dictionary<string, object> authOk = null;
                    while (!cts.IsCancellationRequested && sock.State == WebSocketState.Open)
                    {
                        string text = await ReceiveTextAsync(sock, 12000, cts.Token);
                        if (text == null) break;
                        Dictionary<string, object> msg = J.Parse(text) as Dictionary<string, object>;
                        if (msg == null) continue;
                        string typ = J.S(msg, "type", "");
                        if (typ == "auth_ok")
                        {
                            heartbeatSec = Math.Max(5, Math.Min(60, J.I(msg, "heartbeat_sec", 15)));
                            authOk = msg;
                            break;
                        }
                        if (typ == "auth_error")
                        {
                            string code = J.S(msg, "code", "auth_error");
                            string message = J.S(msg, "message", "认证失败");
                            WsStatus = code == "client_pending" ? "pending_approval" : "auth_failed";
                            LastError = code + ": " + message;
                            log(Config.client_no + " " + message + "（" + code + "）");
                            break;
                        }
                    }
                    if (authOk == null)
                    {
                        try { sock.Dispose(); } catch { }
                        await Task.Delay(Math.Max(backoff, 3000), cts.Token).ContinueWith(t => { });
                        backoff = Math.Min(backoff * 2, 30000);
                        continue;
                    }
                    backoff = 1000;
                    Connected = true;
                    WsStatus = "connected";
                    LastError = "";
                    log("已连接 AREON 服务端：" + Config.server_url);
                    Dictionary<string, object> cfgObj = J.Obj(authOk, "config");
                    if (cfgObj != null) HandleConfig(cfgObj, true);
                    Task.Run(async () => { try { await SendStatusAsync(); } catch { } });
                    StartPingLoop();
                    await ReadLoop(sock);
                }
                catch (OperationCanceledException) { }
                catch (Exception ex)
                {
                    if (!cts.IsCancellationRequested)
                    {
                        LastError = ex.Message;
                        log("连接错误：" + ex.Message);
                    }
                }
                Connected = false;
                if (!cts.IsCancellationRequested)
                {
                    WsStatus = "reconnecting";
                    try { await Task.Delay(backoff, cts.Token); } catch { }
                    backoff = Math.Min(backoff * 2, 30000);
                }
            }
        }

        private void StartPingLoop()
        {
            if (pingTask != null && !pingTask.IsCompleted) return;
            pingTask = Task.Run(async () =>
            {
                while (!cts.IsCancellationRequested && Connected)
                {
                    try
                    {
                        await Task.Delay(Math.Max(heartbeatSec, 5) * 1000, cts.Token);
                        if (!Connected) break;
                        Dictionary<string, object> p = new Dictionary<string, object>();
                        p["type"] = "ping";
                        p["ts"] = FrameCache.NowMs();
                        await SendTextAsync(J.ToJson(p));
                    }
                    catch { break; }
                }
            });
        }

        private async Task ReadLoop(ClientWebSocket sock)
        {
            while (!cts.IsCancellationRequested && sock.State == WebSocketState.Open)
            {
                string text = await ReceiveTextAsync(sock, 0, cts.Token);
                if (text == null) break;
                Dictionary<string, object> msg = null;
                try { msg = J.Parse(text) as Dictionary<string, object>; } catch { }
                if (msg == null) continue;
                string typ = J.S(msg, "type", "");
                if (typ == "config")
                {
                    Dictionary<string, object> cfg = J.Obj(msg, "config");
                    if (cfg != null) HandleConfig(cfg, false);
                }
                else if (typ == "ack" || typ == "nack")
                {
                    string seq = J.S(msg, "sequence_id", "");
                    string status = J.S(msg, "status", typ == "nack" ? "error" : "ok");
                    string reason = J.S(msg, "reason", "");
                    TaskCompletionSource<string> tcs;
                    if (pendingAcks.TryRemove(seq, out tcs)) tcs.TrySetResult(status + "|" + reason);
                    if (status == "ok" || status == "duplicate" || status == "rejected") cache.Remove(seq);
                    bool dummy;
                    inFlight.TryRemove(seq, out dummy);
                    if (status == "rejected" || status == "error")
                    {
                        log("上传失败 seq=" + seq + " " + status + " " + reason);
                    }
                }
                else if (typ == "auth_error")
                {
                    LastError = J.S(msg, "code", "") + ": " + J.S(msg, "message", "");
                    break;
                }
                else if (typ == "error")
                {
                    LastError = J.S(msg, "message", "服务端错误");
                }
            }
            Connected = false;
            WsStatus = "reconnecting";
            log("服务端连接已断开，正在重连…");
        }

        private async Task<string> ReceiveTextAsync(ClientWebSocket sock, int timeoutMs, CancellationToken token)
        {
            byte[] buffer = new byte[8192];
            MemoryStream ms = new MemoryStream();
            CancellationTokenSource linked = timeoutMs > 0 ? CancellationTokenSource.CreateLinkedTokenSource(token) : null;
            try
            {
                if (linked != null) linked.CancelAfter(timeoutMs);
                CancellationToken ct = linked != null ? linked.Token : token;
                while (true)
                {
                    WebSocketReceiveResult res = await sock.ReceiveAsync(new ArraySegment<byte>(buffer), ct);
                    if (res.MessageType == WebSocketMessageType.Close)
                    {
                        try { await sock.CloseOutputAsync(WebSocketCloseStatus.NormalClosure, "", CancellationToken.None); } catch { }
                        return null;
                    }
                    if (res.MessageType == WebSocketMessageType.Text) ms.Write(buffer, 0, res.Count);
                    if (res.EndOfMessage)
                    {
                        if (res.MessageType == WebSocketMessageType.Text) return Encoding.UTF8.GetString(ms.ToArray());
                        ms.SetLength(0);
                    }
                }
            }
            catch (OperationCanceledException)
            {
                return null;
            }
            finally
            {
                if (linked != null) linked.Dispose();
            }
        }

        private async Task SendTextAsync(string text)
        {
            ClientWebSocket sock = ws;
            if (sock == null || sock.State != WebSocketState.Open) throw new Exception("未连接服务端");
            byte[] bytes = Encoding.UTF8.GetBytes(text);
            await sendLock.WaitAsync();
            try
            {
                await sock.SendAsync(new ArraySegment<byte>(bytes), WebSocketMessageType.Text, true, cts.Token);
            }
            finally { sendLock.Release(); }
        }

        private void HandleConfig(Dictionary<string, object> cfg, bool initial)
        {
            ConfigVersion = J.S(cfg, "config_version", "");
            Dictionary<string, ServerInstance> next = new Dictionary<string, ServerInstance>();
            foreach (object o in J.Arr(cfg, "serial_instances"))
            {
                Dictionary<string, object> item = o as Dictionary<string, object>;
                if (item == null) continue;
                ServerInstance si = new ServerInstance();
                si.instance_id = J.S(item, "instance_id", "");
                si.port_name = J.S(item, "port_name", "");
                si.device_no = J.S(item, "device_no", "");
                si.protocol_type = J.S(item, "protocol_type", "text");
                si.enabled = J.B(item, "enabled", false);
                si.ingest_ready = J.B(item, "ingest_ready", false);
                Dictionary<string, object> p = J.Obj(item, "params");
                SerialParams sp = new SerialParams();
                if (p != null)
                {
                    sp.baud_rate = J.I(p, "baud_rate", 9600);
                    sp.data_bits = J.I(p, "data_bits", 8);
                    sp.stop_bits = J.D(p, "stop_bits", 1);
                    sp.parity = J.S(p, "parity", "none");
                    sp.flow_control = J.S(p, "flow_control", "none");
                    sp.receive_timeout_ms = J.I(p, "receive_timeout_ms", 200);
                    sp.write_timeout_ms = J.I(p, "write_timeout_ms", 1000);
                    sp.buffer_limit_bytes = J.I(p, "buffer_limit_bytes", 65536);
                    sp.auto_reconnect = J.B(p, "auto_reconnect", true);
                    sp.reconnect_interval_ms = J.I(p, "reconnect_interval_ms", 5000);
                }
                si.params_spec = sp;
                Dictionary<string, object> parser = J.Obj(item, "parser");
                if (parser != null)
                {
                    si.parser_key = J.S(parser, "parser_key", "");
                    si.parser_format = J.S(parser, "format", "");
                    Dictionary<string, object> frame = J.Obj(parser, "frame");
                    if (frame != null) si.frame_spec = frame;
                }
                if (si.frame_spec.Count == 0)
                {
                    if (si.parser_format == "nmea")
                    {
                        si.frame_spec["mode"] = "delimiter";
                        si.frame_spec["delimiter"] = "\n";
                        si.frame_spec["max_frame_bytes"] = 1024;
                    }
                    else
                    {
                        si.frame_spec["mode"] = "json_stream";
                        si.frame_spec["max_frame_bytes"] = 4096;
                    }
                }
                if (!string.IsNullOrEmpty(si.instance_id)) next[si.instance_id] = si;
            }
            lock (configGate) { bindings = next; }
            SyncSerialRunners();
            log(initial ? "已获取配置 " + ConfigVersion + "（绑定串口 " + next.Count + "）" : "收到配置更新 " + ConfigVersion);
            Task.Run(async () =>
            {
                try
                {
                    Dictionary<string, object> ack = new Dictionary<string, object>();
                    ack["type"] = "config_ack";
                    ack["config_version"] = ConfigVersion;
                    await SendTextAsync(J.ToJson(ack));
                }
                catch { }
            });
        }

        public void SyncSerialRunners()
        {
            Dictionary<string, ServerInstance> current;
            lock (configGate) current = new Dictionary<string, ServerInstance>(bindings);
            List<LocalInstance> locals = Config.local_instances ?? new List<LocalInstance>();
            lock (runnerGate)
            {
                foreach (LocalInstance li in locals)
                {
                    ServerInstance si;
                    if (!current.TryGetValue(li.instance_id, out si) || !si.enabled || !si.ingest_ready)
                    {
                        StopRunnerLocked(li.instance_id);
                        continue;
                    }
                    string portName = !string.IsNullOrEmpty(si.port_name) ? si.port_name : li.port_name;
                    LocalInstance effective = new LocalInstance();
                    effective.instance_id = li.instance_id;
                    effective.port_name = portName;
                    effective.enabled = li.enabled;
                    effective.@params = si.params_spec ?? li.@params ?? new SerialParams();
                    string frameJson = J.ToJson(si.frame_spec);
                    string key = portName + "|" + J.ToJson(effective.@params) + "|" + frameJson + "|" + si.protocol_type + "|" + si.device_no;
                    string oldKey;
                    if (runners.ContainsKey(li.instance_id) && runnerKeys.TryGetValue(li.instance_id, out oldKey) && oldKey == key) continue;
                    StopRunnerLocked(li.instance_id);
                    SerialRunner runner = new SerialRunner(li.instance_id, effective, si,
                        delegate(string id, string st) { },
                        OnRunnerFrame,
                        delegate(SerialRunner r, string message) { log("[" + r.InstanceId + "] " + message); });
                    runner.Status = "connecting";
                    runners[li.instance_id] = runner;
                    runnerKeys[li.instance_id] = key;
                    runner.Start();
                }
                List<string> remove = new List<string>();
                foreach (string id in runners.Keys)
                {
                    bool exists = false;
                    foreach (LocalInstance li in locals) if (li.instance_id == id) { exists = true; break; }
                    if (!exists) remove.Add(id);
                }
                foreach (string id in remove) StopRunnerLocked(id);
            }
        }

        private void StopRunnerLocked(string id)
        {
            SerialRunner r;
            if (runners.TryGetValue(id, out r))
            {
                try { r.Stop(); } catch { }
                runners.Remove(id);
            }
            runnerKeys.Remove(id);
        }

        private void OnRunnerFrame(SerialRunner runner, byte[] bytes)
        {
            ServerInstance si;
            lock (configGate)
            {
                if (!bindings.TryGetValue(runner.InstanceId, out si)) return;
            }
            string raw;
            if (si.data_format == "hex" || si.protocol_type == "binary")
            {
                raw = BitConverter.ToString(bytes).Replace("-", "");
            }
            else
            {
                raw = Encoding.UTF8.GetString(bytes).TrimEnd('\r', '\n');
            }
            if (string.IsNullOrEmpty(raw)) return;
            long now = FrameCache.NowMs();
            int rand = new Random().Next(0, 0xFFFFFF);
            CachedFrame f = new CachedFrame();
            f.sequence_id = si.instance_id + "-" + now + "-" + rand.ToString("x6");
            f.instance_id = si.instance_id;
            f.device_no = si.device_no;
            f.protocol_type = si.protocol_type;
            f.data_format = si.data_format;
            f.raw_data = raw;
            f.collection_timestamp = DateTime.UtcNow.ToString("yyyy-MM-ddTHH:mm:ss.fffZ");
            f.client_timestamp = f.collection_timestamp;
            f.serial_port = runner.Local.port_name;
            f.created_at_ms = now;
            cache.Add(f);
        }

        private async Task SenderLoop()
        {
            while (!cts.IsCancellationRequested)
            {
                try
                {
                    await Task.Delay(500, cts.Token);
                    if (!Connected) continue;
                    List<CachedFrame> pending = cache.Snapshot().OrderBy(x => x.created_at_ms).Take(20).ToList();
                    foreach (CachedFrame f in pending)
                    {
                        if (cts.IsCancellationRequested) break;
                        if (!inFlight.TryAdd(f.sequence_id, true)) continue;
                        try
                        {
                            string status = await SendFrameAndWaitAck(f);
                            if (status.StartsWith("ok|") || status.StartsWith("duplicate|") || status.StartsWith("rejected|"))
                            {
                                cache.Remove(f.sequence_id);
                            }
                            else
                            {
                                break;
                            }
                        }
                        catch
                        {
                            break;
                        }
                        finally { bool dummy; inFlight.TryRemove(f.sequence_id, out dummy); }
                    }
                }
                catch (OperationCanceledException) { break; }
                catch { }
            }
        }

        private async Task<string> SendFrameAndWaitAck(CachedFrame f)
        {
            TaskCompletionSource<string> tcs = new TaskCompletionSource<string>();
            pendingAcks[f.sequence_id] = tcs;
            Dictionary<string, object> msg = new Dictionary<string, object>();
            msg["type"] = "data";
            msg["instance_id"] = f.instance_id;
            msg["sequence_id"] = f.sequence_id;
            msg["protocol_type"] = f.protocol_type;
            msg["data_format"] = f.data_format;
            msg["raw_data"] = f.raw_data;
            msg["collection_timestamp"] = f.collection_timestamp;
            msg["client_timestamp"] = f.client_timestamp;
            msg["serial_port"] = f.serial_port;
            msg["connection_status"] = "online";
            await SendTextAsync(J.ToJson(msg));
            Task completed = await Task.WhenAny(tcs.Task, Task.Delay(10000));
            TaskCompletionSource<string> tmp;
            pendingAcks.TryRemove(f.sequence_id, out tmp);
            if (completed == tcs.Task) return await tcs.Task;
            throw new TimeoutException("等待服务端 ACK 超时");
        }

        private async Task StatusLoop()
        {
            while (!cts.IsCancellationRequested)
            {
                try
                {
                    await Task.Delay(5000, cts.Token);
                    await SendStatusAsync();
                }
                catch (OperationCanceledException) { break; }
                catch { }
            }
        }

        public async Task SendStatusAsync()
        {
            if (!Connected) return;
            List<object> list = new List<object>();
            List<LocalInstance> locals = Config.local_instances ?? new List<LocalInstance>();
            Dictionary<string, SerialRunner> rs;
            lock (runnerGate) rs = new Dictionary<string, SerialRunner>(runners);
            Dictionary<string, ServerInstance> bs;
            lock (configGate) bs = new Dictionary<string, ServerInstance>(bindings);
            foreach (LocalInstance li in locals)
            {
                SerialRunner r;
                rs.TryGetValue(li.instance_id, out r);
                ServerInstance si;
                bs.TryGetValue(li.instance_id, out si);
                Dictionary<string, object> it = new Dictionary<string, object>();
                it["instance_id"] = li.instance_id;
                it["port_name"] = !string.IsNullOrEmpty(li.port_name) ? li.port_name : (si != null ? si.port_name : "");
                it["params"] = li.@params ?? new SerialParams();
                it["enabled"] = li.enabled;
                it["status"] = r != null ? r.Status : (si != null && si.enabled && si.ingest_ready ? "starting" : "unbound");
                it["last_error"] = r != null ? r.LastError : "";
                it["frames_received"] = r != null ? r.FramesReceived : 0;
                it["bytes_received"] = r != null ? r.BytesReceived : 0;
                it["reconnects"] = r != null ? r.Reconnects : 0;
                it["buffer_count"] = cache.Count;
                if (r != null && !string.IsNullOrEmpty(r.ConnectedAt)) it["connected_at"] = r.ConnectedAt;
                if (r != null && !string.IsNullOrEmpty(r.LastDataAt)) it["last_data_at"] = r.LastDataAt;
                list.Add(it);
            }
            Dictionary<string, object> msg = new Dictionary<string, object>();
            msg["type"] = "status";
            msg["config_version"] = ConfigVersion;
            msg["client_version"] = "1.0.0";
            msg["os"] = "windows";
            msg["hostname"] = Environment.MachineName;
            msg["serial_instances"] = list;
            await SendTextAsync(J.ToJson(msg));
        }

        public List<SerialRunner> RunnerSnapshot()
        {
            lock (runnerGate) return runners.Values.ToList();
        }
    }

    public static class Program
    {
        private static readonly object ConsoleGate = new object();
        private static ConfigStore store;
        private static ClientConfig config;
        private static string token = "";
        private static ClientRuntime runtime;
        private static bool quiet;
        private static readonly HttpClient Http = new HttpClient { Timeout = TimeSpan.FromSeconds(10) };

        private static void Log(string text)
        {
            if (quiet) return;
            lock (ConsoleGate)
            {
                Console.WriteLine("[" + DateTime.Now.ToString("HH:mm:ss") + "] " + text);
            }
        }

        private static string Ask(string prompt, string def)
        {
            lock (ConsoleGate)
            {
                Console.Write(prompt + (string.IsNullOrEmpty(def) ? "：" : "（默认 " + def + "）："));
            }
            string v = Console.ReadLine();
            if (v == null) return def ?? "";
            v = v.Trim();
            return v.Length == 0 ? (def ?? "") : v;
        }

        private static string ArgValue(string[] args, string name)
        {
            for (int i = 0; i < args.Length; i++)
            {
                if (args[i] == name && i + 1 < args.Length) return args[i + 1];
                if (args[i].StartsWith(name + "=")) return args[i].Substring(name.Length + 1);
            }
            return null;
        }

        private static bool HasFlag(string[] args, string name)
        {
            foreach (string a in args) if (a == name) return true;
            return false;
        }

        private static string DefaultDataDir()
        {
            string env = Environment.GetEnvironmentVariable("AREON_SERIAL_CLIENT_DATA_DIR");
            if (!string.IsNullOrEmpty(env)) return env;
            // 便携模式：config.json / credential.token / queue 与程序放在同一目录
            return AppDomain.CurrentDomain.BaseDirectory.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        }

        private static void PrintHelp()
        {
            Console.WriteLine("AREON RS232 串口客户端 " + Version());
            Console.WriteLine("用法：areon-serial-client.exe [--data-dir 目录] [--server URL] [--name 名称] [--self-test]");
            Console.WriteLine("默认数据目录为程序所在目录（config.json、credential.token、queue 都在同一文件夹）。");
            Console.WriteLine("直接双击打开后按控制台提示操作：输入服务端地址与名称 → 自动注册 → 等待管理员审核 → 添加串口 → 管理员绑定后自动采集上报。");
        }

        private static string Version() { return "1.0.0"; }

        private static async Task<bool> RegisterAsync()
        {
            try
            {
                Dictionary<string, object> body = new Dictionary<string, object>();
                body["name"] = string.IsNullOrEmpty(config.client_name) ? Environment.MachineName : config.client_name;
                body["os"] = "windows";
                body["client_version"] = Version();
                body["hostname"] = Environment.MachineName;
                string url = config.server_url.TrimEnd('/') + "/device/api/serial/register";
                HttpRequestMessage req = new HttpRequestMessage(HttpMethod.Post, url);
                req.Content = new StringContent(J.ToJson(body), Encoding.UTF8, "application/json");
                HttpResponseMessage resp = await Http.SendAsync(req);
                string text = await resp.Content.ReadAsStringAsync();
                Dictionary<string, object> parsed = null;
                try { parsed = J.Parse(text) as Dictionary<string, object>; } catch { }
                if (!resp.IsSuccessStatusCode || parsed == null || !J.B(parsed, "success", false))
                {
                    Log("注册失败：" + text);
                    return false;
                }
                Dictionary<string, object> data = J.Obj(parsed, "data");
                config.client_no = J.S(data, "client_no", "");
                token = J.S(data, "token", "");
                store.Save(config);
                store.SaveToken(token);
                Log("注册成功：客户端编号 " + config.client_no + "，状态 " + J.S(data, "status", "pending"));
                Log("请管理员在 AREON 设备管理 → 现场客户端 中审核授权并分配组织；审核后本程序会自动连接。");
                return true;
            }
            catch (Exception ex)
            {
                Log("注册请求失败：" + ex.Message);
                return false;
            }
        }

        private static bool ValidateServerUrl(string url, out string error)
        {
            error = "";
            Uri u;
            if (!Uri.TryCreate(url, UriKind.Absolute, out u)) { error = "服务端地址无效"; return false; }
            if (u.Scheme != "https" && u.Scheme != "http") { error = "服务端地址只支持 https"; return false; }
            if (u.Scheme == "http" && u.Host != "127.0.0.1" && u.Host != "localhost" && u.Host != "::1")
            {
                error = "非本机地址必须使用 https";
                return false;
            }
            return true;
        }

        private static void PrintStatus()
        {
            lock (ConsoleGate)
            {
                Console.WriteLine("客户端: " + (string.IsNullOrEmpty(config.client_no) ? "未注册" : config.client_no) +
                    " / " + config.client_name + " | 服务端: " + config.server_url);
                Console.WriteLine("连接状态: " + (runtime != null ? runtime.WsStatus : "未启动") +
                    (runtime != null && !string.IsNullOrEmpty(runtime.LastError) ? " | " + runtime.LastError : "") +
                    " | 配置版本: " + (runtime != null ? runtime.ConfigVersion : ""));
                if (config.local_instances == null || config.local_instances.Count == 0)
                {
                    Console.WriteLine("本地串口: 未配置（输入 add 添加）");
                }
                else
                {
                    List<SerialRunner> rs = runtime != null ? runtime.RunnerSnapshot() : new List<SerialRunner>();
                    foreach (LocalInstance li in config.local_instances)
                    {
                        SerialRunner r = rs.FirstOrDefault(x => x.InstanceId == li.instance_id);
                        string st = r != null ? r.Status + (string.IsNullOrEmpty(r.LastError) ? "" : " (" + r.LastError + ")") : "等待绑定/未采集";
                        string dev = (r != null && r.Binding != null) ? r.Binding.device_no : "未绑定";
                        Console.WriteLine("  - " + li.instance_id + " | " + li.port_name + " | " + li.@params.baud_rate +
                            " " + li.@params.data_bits + "/" + li.@params.parity + "/" + li.@params.stop_bits +
                            " | " + st + " | 设备: " + dev);
                    }
                }
            }
        }

        private static void AddOrUpdateInstance()
        {
            LocalInstance li = new LocalInstance();
            li.instance_id = Ask("串口实例 ID（字母数字/短横线）", "inst-1");
            li.port_name = Ask("串口端口（如 COM3）", "");
            li.label = Ask("备注名称", "RS232 设备");
            li.@params.baud_rate = ParseInt(Ask("波特率", "9600"), 9600);
            li.@params.data_bits = ParseInt(Ask("数据位（5/6/7/8）", "8"), 8);
            li.@params.stop_bits = ParseDouble(Ask("停止位（1/1.5/2）", "1"), 1);
            li.@params.parity = Ask("校验位（none/even/odd/mark/space）", "none").ToLowerInvariant();
            li.@params.flow_control = Ask("流控（none/rts_cts/xon_xoff）", "none").ToLowerInvariant();
            li.@params.receive_timeout_ms = ParseInt(Ask("读取超时毫秒", "200"), 200);
            li.@params.reconnect_interval_ms = ParseInt(Ask("重连间隔毫秒", "5000"), 5000);
            li.@params.auto_reconnect = Ask("自动重连（y/n）", "y").ToLowerInvariant() != "n";
            li.enabled = true;
            if (string.IsNullOrEmpty(li.instance_id) || string.IsNullOrEmpty(li.port_name))
            {
                Console.WriteLine("实例 ID 与端口不能为空");
                return;
            }
            int idx = config.local_instances.FindIndex(x => x.instance_id == li.instance_id);
            if (idx >= 0) config.local_instances[idx] = li; else config.local_instances.Add(li);
            store.Save(config);
            if (runtime != null)
            {
                runtime.Config = config;
                runtime.SyncSerialRunners();
                Task.Run(async () => { try { await runtime.SendStatusAsync(); } catch { } });
            }
            Console.WriteLine("已保存本地串口配置。等待管理员在设备管理 → 现场客户端 绑定正式设备后自动采集。");
        }

        private static int ParseInt(string s, int def)
        {
            int v;
            return int.TryParse(s, out v) ? v : def;
        }

        private static double ParseDouble(string s, double def)
        {
            double v;
            return double.TryParse(s, NumberStyles.Float, CultureInfo.InvariantCulture, out v) ? v : def;
        }

        private static void RemoveInstance()
        {
            string id = Ask("要删除的串口实例 ID", "");
            int removed = config.local_instances.RemoveAll(x => x.instance_id == id);
            if (removed > 0)
            {
                store.Save(config);
                if (runtime != null) runtime.SyncSerialRunners();
                Console.WriteLine("已删除本地配置（不删除 AREON 设备档案与历史数据）。");
            }
            else Console.WriteLine("未找到该实例");
        }

        private static void ListPorts()
        {
            string[] names = SerialPort.GetPortNames();
            Array.Sort(names);
            Console.WriteLine(names.Length == 0 ? "未发现串口" : "本机串口: " + string.Join(", ", names));
        }

        private static void TestPort()
        {
            string port = Ask("测试串口端口", config.local_instances.Count > 0 ? config.local_instances[0].port_name : "");
            if (string.IsNullOrEmpty(port)) { Console.WriteLine("端口不能为空"); return; }
            SerialParams p = config.local_instances.Count > 0 ? config.local_instances[0].@params : new SerialParams();
            try
            {
                using (SerialPort sp = new SerialPort(port, p.baud_rate, p.data_bits == 8 ? Parity.None : Parity.None, p.data_bits))
                {
                    sp.ReadTimeout = 300;
                    sp.Open();
                    Console.WriteLine("串口 " + port + " 可正常打开");
                }
            }
            catch (Exception ex)
            {
                Console.WriteLine("串口测试失败：" + ex.Message);
            }
        }

        private static void HandleCommand(string line)
        {
            string cmd = (line ?? "").Trim().ToLowerInvariant();
            if (cmd == "" ) return;
            if (cmd == "help" || cmd == "?") { PrintHelp(); return; }
            if (cmd == "status" || cmd == "s") { PrintStatus(); return; }
            if (cmd == "add" || cmd == "edit") { AddOrUpdateInstance(); return; }
            if (cmd == "remove" || cmd == "del") { RemoveInstance(); return; }
            if (cmd == "list" || cmd == "ports") { ListPorts(); PrintStatus(); return; }
            if (cmd == "test") { TestPort(); return; }
            if (cmd == "reload") { runtime.SyncSerialRunners(); Console.WriteLine("已刷新"); return; }
            if (cmd == "retry")
            {
                if (runtime != null) Task.Run(async () => { try { await runtime.SendStatusAsync(); } catch { } });
                Console.WriteLine("已请求刷新");
                return;
            }
            if (cmd == "quit" || cmd == "exit") return;
            Console.WriteLine("未知命令，输入 help 查看命令");
        }

        private static int SelfTest()
        {
            int pass = 0, fail = 0;
            Action<string, bool, string> check = delegate(string name, bool ok, string detail)
            {
                Console.WriteLine((ok ? "PASS " : "FAIL ") + name + (string.IsNullOrEmpty(detail) ? "" : " :: " + detail));
                if (ok) pass++; else fail++;
            };
            // JSON stream half + sticky
            Dictionary<string, object> js = new Dictionary<string, object>();
            js["mode"] = "json_stream"; js["max_frame_bytes"] = 4096;
            FrameSplitter f = new FrameSplitter(js);
            List<FrameEvent> e1 = f.Feed(Encoding.UTF8.GetBytes("{\"a\":1},{\"b\":"));
            List<FrameEvent> e2 = f.Feed(Encoding.UTF8.GetBytes("2}\r\n"));
            List<FrameEvent> e1f = e1.Where(x => !x.IsError).ToList();
            List<FrameEvent> e2f = e2.Where(x => !x.IsError).ToList();
            check("json_stream 半包/粘包分帧", e1f.Count == 1 && e2f.Count == 1 &&
                Encoding.UTF8.GetString(e1f[0].Data) == "{\"a\":1}" && Encoding.UTF8.GetString(e2f[0].Data) == "{\"b\":2}", "");
            // delimiter
            Dictionary<string, object> dl = new Dictionary<string, object>();
            dl["mode"] = "delimiter"; dl["delimiter"] = "\n"; dl["max_frame_bytes"] = 1024;
            f = new FrameSplitter(dl);
            List<FrameEvent> de = f.Feed(Encoding.UTF8.GetBytes("line1\r\nline2\npart"));
            check("delimiter 多行分帧", de.Count == 2 && Encoding.UTF8.GetString(de[0].Data) == "line1\r" && Encoding.UTF8.GetString(de[1].Data) == "line2", "");
            // length field
            Dictionary<string, object> lf = new Dictionary<string, object>();
            lf["mode"] = "length_field"; lf["length_offset"] = 0; lf["length_bytes"] = 2; lf["length_endian"] = "big"; lf["max_frame_bytes"] = 256;
            f = new FrameSplitter(lf);
            List<FrameEvent> le = f.Feed(new byte[] { 0, 5, 0xAA, 0xBB, 0xCC });
            check("length_field 大端分帧", le.Count == 1 && le[0].Data != null && le[0].Data.Length == 5, "");
            // fixed
            Dictionary<string, object> fx = new Dictionary<string, object>();
            fx["mode"] = "fixed"; fx["length"] = 3; fx["max_frame_bytes"] = 16;
            f = new FrameSplitter(fx);
            List<FrameEvent> fe = f.Feed(Encoding.UTF8.GetBytes("abcdefg"));
            check("fixed 固定长度分帧", fe.Count == 2 && Encoding.UTF8.GetString(fe[0].Data) == "abc", "");
            // header/footer
            Dictionary<string, object> hf = new Dictionary<string, object>();
            hf["mode"] = "header_footer"; hf["header_hex"] = "02"; hf["footer_hex"] = "03"; hf["max_frame_bytes"] = 256;
            f = new FrameSplitter(hf);
            List<FrameEvent> he = f.Feed(new byte[] { 1, 2, 65, 3, 2, 66, 3 });
            List<FrameEvent> hframes = he.Where(x => !x.IsError).ToList();
            check("header_footer 帧头帧尾分帧", hframes.Count == 2 && hframes[0].Data[0] == 2 && hframes[0].Data.Last() == 3, "");
            // url validation
            string err;
            check("非回环 http 拒绝", !ValidateServerUrl("http://192.168.1.10:12401", out err), err);
            check("回环 http 允许", ValidateServerUrl("http://127.0.0.1:12401", out err), "");
            // config roundtrip
            string tmp = Path.Combine(Path.GetTempPath(), "areon-selftest-" + Guid.NewGuid().ToString("N"));
            try
            {
                ConfigStore cs = new ConfigStore(tmp);
                ClientConfig cfg = new ClientConfig();
                cfg.server_url = "https://example.com";
                cfg.client_name = "测试";
                LocalInstance li = new LocalInstance();
                li.instance_id = "inst-t";
                li.port_name = "COM9";
                li.@params.baud_rate = 19200;
                cfg.local_instances.Add(li);
                cs.Save(cfg);
                ClientConfig loaded = cs.Load();
                check("配置保存/读取", loaded.server_url == "https://example.com" && loaded.local_instances.Count == 1 && loaded.local_instances[0].@params.baud_rate == 19200, "");
            }
            finally { try { if (Directory.Exists(tmp)) Directory.Delete(tmp, true); } catch { } }
            Console.WriteLine("SUMMARY " + pass + "/" + (pass + fail) + " pass");
            return fail == 0 ? 0 : 1;
        }

        public static int Main(string[] args)
        {
            Console.OutputEncoding = Encoding.UTF8;
            if (HasFlag(args, "--help") || HasFlag(args, "-h")) { PrintHelp(); return 0; }
            if (HasFlag(args, "--version") || HasFlag(args, "-V")) { Console.WriteLine("areon-serial-client " + Version()); return 0; }
            if (HasFlag(args, "--self-test")) return SelfTest();
            quiet = HasFlag(args, "--quiet");
            string dataDir = ArgValue(args, "--data-dir");
            if (string.IsNullOrEmpty(dataDir)) dataDir = DefaultDataDir();
            store = new ConfigStore(dataDir);
            config = store.Load();
            token = store.LoadToken();
            string serverArg = ArgValue(args, "--server");
            string nameArg = ArgValue(args, "--name");
            if (!string.IsNullOrEmpty(serverArg)) config.server_url = serverArg.Trim();
            if (!string.IsNullOrEmpty(nameArg)) config.client_name = nameArg.Trim();
            if (!quiet) Console.WriteLine("AREON RS232 串口客户端 " + Version() + "  |  数据目录: " + dataDir);
            if (string.IsNullOrEmpty(config.server_url))
            {
                config.server_url = Ask("请输入 AREON 服务端地址（如 https://areon.example.com）", "http://127.0.0.1:12401");
            }
            string urlErr;
            if (!ValidateServerUrl(config.server_url, out urlErr))
            {
                Console.WriteLine("服务端地址无效：" + urlErr);
                return 1;
            }
            if (string.IsNullOrEmpty(config.client_name)) config.client_name = Ask("请输入客户端名称", Environment.MachineName);
            store.Save(config);
            if (string.IsNullOrEmpty(config.client_no) || string.IsNullOrEmpty(token))
            {
                if (!RegisterAsync().Result) return 2;
            }
            // 命令行添加/更新串口实例（用于自动化或快速部署）：--add-instance inst-1=COM3 (可重复)
            for (int i = 0; i < args.Length; i++)
            {
                string val = null;
                if (args[i] == "--add-instance" && i + 1 < args.Length) val = args[i + 1];
                else if (args[i].StartsWith("--add-instance=")) val = args[i].Substring("--add-instance=".Length);
                if (!string.IsNullOrEmpty(val))
                {
                    string[] parts = val.Split('=');
                    string id = parts.Length > 0 ? parts[0].Trim() : "inst-1";
                    string port = parts.Length > 1 ? parts[1].Trim() : "";
                    int baud = parts.Length > 2 ? ParseInt(parts[2], 9600) : 9600;
                    LocalInstance li = new LocalInstance();
                    li.instance_id = id; li.port_name = port; li.label = port; li.enabled = true; li.@params.baud_rate = baud;
                    int idx = config.local_instances.FindIndex(x => x.instance_id == id);
                    if (idx >= 0) config.local_instances[idx] = li; else config.local_instances.Add(li);
                }
            }
            store.Save(config);
            runtime = new ClientRuntime(store, config, token, Log);
            runtime.Start();
            if (!quiet)
            {
                Console.WriteLine("已启动。命令：status 状态 | add 添加串口 | list 串口与状态 | test 测试串口 | remove 删除串口 | retry 刷新 | quit 退出");
                PrintStatus();
            }
            int testSeconds = ParseInt(ArgValue(args, "--test-seconds") ?? "", 0);
            if (testSeconds > 0)
            {
                Thread.Sleep(testSeconds * 1000);
                runtime.Stop();
                return 0;
            }
            while (true)
            {
                string line;
                lock (ConsoleGate) { Console.Write("> "); }
                line = Console.ReadLine();
                if (line == null) break;
                string cmd = line.Trim().ToLowerInvariant();
                if (cmd == "quit" || cmd == "exit") break;
                try { HandleCommand(line); } catch (Exception ex) { Console.WriteLine("操作失败：" + ex.Message); }
            }
            runtime.Stop();
            return 0;
        }
    }

}
