import { Tabs } from '@mantine/core';
import { IconArrowDownLeft, IconKey, IconList, IconWebhook } from '@tabler/icons-react';
import { useSearchParams } from 'react-router-dom';
import { useBusiness } from './api/business';
import { PageHeader } from './components/PageHeader';
import { QueryState } from './components/QueryState';
import { EndpointsTab } from './integrations/EndpointsTab';
import { DeliveriesTab } from './integrations/DeliveriesTab';
import { InboundTab } from './integrations/InboundTab';
import { ApiKeysTab } from './integrations/ApiKeysTab';
import { useBid } from './useBid';

const TABS = ['webhooks', 'deliveries', 'inbound', 'api-keys'] as const;

export function IntegrationsPage() {
  const bid = useBid();
  const business = useBusiness(bid);
  const [params, setParams] = useSearchParams();
  const tabParam = params.get('tab');
  const tab = (TABS as readonly string[]).includes(tabParam ?? '') ? tabParam! : 'webhooks';

  return (
    <>
      <PageHeader
        title="Интеграции"
        description="Двусторонний обмен с CRM: исходящие вебхуки, входящие события и REST API"
      />
      <QueryState isPending={business.isPending} error={business.error}>
        {business.data && (
          <Tabs
            value={tab}
            onChange={(t) => t && setParams({ tab: t }, { replace: true })}
            keepMounted={false}
          >
            <Tabs.List mb="md">
              <Tabs.Tab value="webhooks" leftSection={<IconWebhook size={16} />}>
                Вебхуки
              </Tabs.Tab>
              <Tabs.Tab value="deliveries" leftSection={<IconList size={16} />}>
                Журнал доставок
              </Tabs.Tab>
              <Tabs.Tab value="inbound" leftSection={<IconArrowDownLeft size={16} />}>
                Входящие события
              </Tabs.Tab>
              <Tabs.Tab value="api-keys" leftSection={<IconKey size={16} />}>
                API-ключи
              </Tabs.Tab>
            </Tabs.List>
            <Tabs.Panel value="webhooks">
              <EndpointsTab bid={bid} />
            </Tabs.Panel>
            <Tabs.Panel value="deliveries">
              <DeliveriesTab bid={bid} tz={business.data.timezone} />
            </Tabs.Panel>
            <Tabs.Panel value="inbound">
              <InboundTab bid={bid} tz={business.data.timezone} />
            </Tabs.Panel>
            <Tabs.Panel value="api-keys">
              <ApiKeysTab bid={bid} tz={business.data.timezone} />
            </Tabs.Panel>
          </Tabs>
        )}
      </QueryState>
    </>
  );
}
