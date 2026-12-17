import io
import tarfile
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

import deploy


class AgentRelease(unittest.TestCase):
    def test_bundle(self):
        with tempfile.TemporaryDirectory() as tmp, patch.object(deploy, 'BUNDLE', Path(tmp) / 'agent.tar.gz'):
            self.assertIsNone(deploy.bundle_version())
            for data, expected in [(b'bad', None), (b'2.2.0\n', '2.2.0')]:
                with tarfile.open(deploy.BUNDLE, 'w:gz') as archive:
                    entry = tarfile.TarInfo('VERSION')
                    entry.size = len(data)
                    archive.addfile(entry, io.BytesIO(data))
                self.assertEqual(deploy.bundle_version(), expected)

    def test_no_downgrade(self):
        deploy.check_upgrade('2.1.2', '2.2.0')
        for version in (None, 'invalid', '2.2.0', '2.10.0'):
            with self.assertRaises(deploy.DeployError):
                deploy.check_upgrade(version, '2.2.0')
