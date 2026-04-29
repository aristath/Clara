import urllib.request
import xml.etree.ElementTree as ET
import json

url = "https://news.google.com/rss?topic=w&output=rss"
req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
try:
    with urllib.request.urlopen(req, timeout=10) as response:
        root = ET.fromstring(response.read())
        items = root.findall(".//item")
        res = []
        for i in items[:30]:
            t = i.find("title").text
            l = i.find("link").text
            res.append({"title": t, "url": l, "source": "Google News"})
        print(json.dumps(res, ensure_ascii=False))
except Exception as e:
    print(f"Error: {e}")
